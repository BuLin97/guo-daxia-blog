window.AUTHORED_POSTS = [
  {
    "id": "post-705fa8d4-309d-4bc8-92df-63cec150ef25",
    "title": "订单增量同步：用 SQLite 验证断点续跑与幂等写入",
    "desc": "从一笔迟到的退款出发，用四条订单变更和一次批内中断，验证游标、业务版本与数据库事务如何协作。",
    "topic": "data",
    "tags": [
      "SQLite",
      "增量同步",
      "幂等写入"
    ],
    "markdown": "## 一笔退款为什么会从报表里消失\n\n假设今天上午的报表已经读到了 10:00。10:05，源系统补录一笔昨天 23:50 生效的退款。如果作业用“业务发生时间大于上次最大值”选择增量，这笔退款就会永远落在扫描范围之外。把窗口向前挪一天能接住这一次补录，却仍然需要回答两个问题：更早的补录怎么办？窗口内重复读到的订单怎么办？\n\n这次实验只维护一张“每笔订单当前状态”表。给它四条输入：订单 A 先付款，随后退款；订单 B 的付款在中间到达；最后再送来一次 A 的旧付款版本。跑完后，A 应为已退款，B 应为已付款。我们还要让程序在第一笔写入后中断一次，再从保存的位置重跑。\n\n## 一个游标，两个不同的顺序\n\n源日志为每条已提交的变更提供唯一的递增位置 seq。读取位置 2 之后的数据，意味着所有位置不超过 2 的记录都已经可见，后续提交也不会插到它们前面。订单的 version 则由业务系统在每次修改时递增，只在同一个订单内比较。业务发生时间可以更早，重复投递的旧版本也可以占用新的日志位置。\n\n游标回答“日志读到了哪里”，订单版本回答“这条消息能否覆盖目标行”。当游标从 3 推到 4，订单 A 的版本完全可以留在 2。此处假设同一订单同一版本的内容相同；如果上游给同一版本发出两种状态，消费端需要记录冲突并追查数据来源。\n\n## 用 SQLite 实现可重跑的一批写入\n\n把下面代码保存为 sync_orders.py，运行 `python3 sync_orders.py`。只用 Python 标准库，SQLite 需为 3.24 或以上。内存数据库让每次实验都从相同的起点开始。示例中只有一个消费进程，每批按源位置顺序取两条。\n\n```python\nimport sqlite3\n\ndb = sqlite3.connect(\":memory:\")\ndb.executescript(\"\"\"\n    CREATE TABLE changes (\n        seq INTEGER PRIMARY KEY, order_id TEXT, version INTEGER, status TEXT\n    );\n    CREATE TABLE orders (\n        order_id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL\n    );\n    CREATE TABLE checkpoint (job TEXT PRIMARY KEY, pos INTEGER NOT NULL);\n    INSERT INTO checkpoint VALUES ('orders', 0);\n\"\"\")\nwith db:\n    db.executemany(\"INSERT INTO changes VALUES (?, ?, ?, ?)\", [\n        (1, \"A\", 1, \"paid\"),\n        (2, \"B\", 1, \"paid\"),\n        (3, \"A\", 2, \"refunded\"),\n        (4, \"A\", 1, \"paid\"),\n    ])\n\ndef position():\n    return db.execute(\"SELECT pos FROM checkpoint WHERE job='orders'\").fetchone()[0]\n\ndef sync_batch(fail_after_first=False):\n    rows = db.execute(\"\"\"\n        SELECT seq, order_id, version, status FROM changes\n        WHERE seq > ? ORDER BY seq LIMIT 2\n    \"\"\", (position(),)).fetchall()\n    if not rows:\n        return 0\n\n    with db:\n        for index, (_, order_id, version, status) in enumerate(rows):\n            db.execute(\"\"\"\n                INSERT INTO orders VALUES (?, ?, ?)\n                ON CONFLICT(order_id) DO UPDATE SET\n                    version = excluded.version, status = excluded.status\n                WHERE excluded.version > orders.version\n            \"\"\", (order_id, version, status))\n            if fail_after_first and index == 0:\n                raise RuntimeError(\"模拟批内中断\")\n        db.execute(\"UPDATE checkpoint SET pos=? WHERE job='orders'\", (rows[-1][0],))\n    return len(rows)\n\ntry:\n    sync_batch(fail_after_first=True)\nexcept RuntimeError:\n    count = db.execute(\"SELECT count(*) FROM orders\").fetchone()[0]\n    print(\"中断后\", position(), count)\n    assert (position(), count) == (0, 0)\n\nwhile sync_batch():\n    print(\"已提交位置\", position())\n\nresult = db.execute(\"SELECT * FROM orders ORDER BY order_id\").fetchall()\nassert result == [(\"A\", 2, \"refunded\"), (\"B\", 1, \"paid\")]\nassert position() == 4 and sync_batch() == 0\nprint(result)\n```\n\n## 沿着输出检查三种故障\n\n```text\n中断后 0 0\n已提交位置 2\n已提交位置 4\n[('A', 2, 'refunded'), ('B', 1, 'paid')]\n```\n\n第一行的两个零分别是持久化游标和目标行数。在第一笔 INSERT 之后抛出异常，连接上下文回滚了这次事务。重试从位置 0 开始，所以订单 A 和 B 都能写进去。如果先单独提交游标，随后写订单失败，重试就会跨过还没落库的记录。\n\n第二批中，位置 3 把 A 更新为版本 2。位置 4 又带来版本 1，UPSERT 的 WHERE 条件保留了退款状态，同时本批仍然把游标推进到 4。可以把版本判断删掉再跑一次，最后的断言会指出旧付款事件覆盖了退款。最后一次空批返回 0，因此调度器可以安全地在稍后继续轮询。\n\n## 搬到真实流水线前要确认什么\n\n先向源系统确认“已提交位置”的语义。普通自增主键可能在事务提交之前分配。如果事务甲先拿到 10，事务乙拿到 11 并先提交，按可见最大主键推进到 11 会漏掉随后才提交的 10。数据库 CDC 提供的可恢复日志位置，或队列按分区提供的消费位置，才有适合这种扫描方式的顺序约定。多分区时要为各分区独立保留游标。\n\n持久化时，把目标表和游标放进同一个支持事务的数据库，并约束同一分区的消费所有权。如果还要发送通知，在同一次事务里插入有唯一事件键的待发送记录，由独立任务发送，并让接收端按事件键去重。订单删除也需要保留带版本的删除标记，否则迟到的旧版本可能重新插入已删除的订单。\n\n上线后，至少分别观测源端已提交位置、作业已提交位置与最老未处理事件的等待时间。若游标持续前进而退款数量出现偏差，可按订单 ID 比较源端与目标端的最新版本。游标能证明一段日志已经扫描，按业务主键对账才能发现错误的覆盖规则。[SQLite UPSERT](https://www.sqlite.org/lang_upsert.html) · [SQLite 事务](https://www.sqlite.org/lang_transaction.html)\n",
    "revision": "aa06c8da123f8ce127f2a445ce048a2c44f5c079c5c389a5bfb2593794cfab88",
    "authored": true,
    "level": "原创",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:00:33.530Z",
    "sections": [
      {
        "title": "一笔退款为什么会从报表里消失",
        "html": "<p>假设今天上午的报表已经读到了 10:00。10:05，源系统补录一笔昨天 23:50 生效的退款。如果作业用“业务发生时间大于上次最大值”选择增量，这笔退款就会永远落在扫描范围之外。把窗口向前挪一天能接住这一次补录，却仍然需要回答两个问题：更早的补录怎么办？窗口内重复读到的订单怎么办？</p>\n<p>这次实验只维护一张“每笔订单当前状态”表。给它四条输入：订单 A 先付款，随后退款；订单 B 的付款在中间到达；最后再送来一次 A 的旧付款版本。跑完后，A 应为已退款，B 应为已付款。我们还要让程序在第一笔写入后中断一次，再从保存的位置重跑。</p>\n"
      },
      {
        "title": "一个游标，两个不同的顺序",
        "html": "<p>源日志为每条已提交的变更提供唯一的递增位置 seq。读取位置 2 之后的数据，意味着所有位置不超过 2 的记录都已经可见，后续提交也不会插到它们前面。订单的 version 则由业务系统在每次修改时递增，只在同一个订单内比较。业务发生时间可以更早，重复投递的旧版本也可以占用新的日志位置。</p>\n<p>游标回答“日志读到了哪里”，订单版本回答“这条消息能否覆盖目标行”。当游标从 3 推到 4，订单 A 的版本完全可以留在 2。此处假设同一订单同一版本的内容相同；如果上游给同一版本发出两种状态，消费端需要记录冲突并追查数据来源。</p>\n"
      },
      {
        "title": "用 SQLite 实现可重跑的一批写入",
        "html": "<p>把下面代码保存为 sync_orders.py，运行 <code>python3 sync_orders.py</code>。只用 Python 标准库，SQLite 需为 3.24 或以上。内存数据库让每次实验都从相同的起点开始。示例中只有一个消费进程，每批按源位置顺序取两条。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>import sqlite3\n\ndb = sqlite3.connect(&quot;:memory:&quot;)\ndb.executescript(&quot;&quot;&quot;\n    CREATE TABLE changes (\n        seq INTEGER PRIMARY KEY, order_id TEXT, version INTEGER, status TEXT\n    );\n    CREATE TABLE orders (\n        order_id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL\n    );\n    CREATE TABLE checkpoint (job TEXT PRIMARY KEY, pos INTEGER NOT NULL);\n    INSERT INTO checkpoint VALUES (&#39;orders&#39;, 0);\n&quot;&quot;&quot;)\nwith db:\n    db.executemany(&quot;INSERT INTO changes VALUES (?, ?, ?, ?)&quot;, [\n        (1, &quot;A&quot;, 1, &quot;paid&quot;),\n        (2, &quot;B&quot;, 1, &quot;paid&quot;),\n        (3, &quot;A&quot;, 2, &quot;refunded&quot;),\n        (4, &quot;A&quot;, 1, &quot;paid&quot;),\n    ])\n\ndef position():\n    return db.execute(&quot;SELECT pos FROM checkpoint WHERE job=&#39;orders&#39;&quot;).fetchone()[0]\n\ndef sync_batch(fail_after_first=False):\n    rows = db.execute(&quot;&quot;&quot;\n        SELECT seq, order_id, version, status FROM changes\n        WHERE seq &gt; ? ORDER BY seq LIMIT 2\n    &quot;&quot;&quot;, (position(),)).fetchall()\n    if not rows:\n        return 0\n\n    with db:\n        for index, (_, order_id, version, status) in enumerate(rows):\n            db.execute(&quot;&quot;&quot;\n                INSERT INTO orders VALUES (?, ?, ?)\n                ON CONFLICT(order_id) DO UPDATE SET\n                    version = excluded.version, status = excluded.status\n                WHERE excluded.version &gt; orders.version\n            &quot;&quot;&quot;, (order_id, version, status))\n            if fail_after_first and index == 0:\n                raise RuntimeError(&quot;模拟批内中断&quot;)\n        db.execute(&quot;UPDATE checkpoint SET pos=? WHERE job=&#39;orders&#39;&quot;, (rows[-1][0],))\n    return len(rows)\n\ntry:\n    sync_batch(fail_after_first=True)\nexcept RuntimeError:\n    count = db.execute(&quot;SELECT count(*) FROM orders&quot;).fetchone()[0]\n    print(&quot;中断后&quot;, position(), count)\n    assert (position(), count) == (0, 0)\n\nwhile sync_batch():\n    print(&quot;已提交位置&quot;, position())\n\nresult = db.execute(&quot;SELECT * FROM orders ORDER BY order_id&quot;).fetchall()\nassert result == [(&quot;A&quot;, 2, &quot;refunded&quot;), (&quot;B&quot;, 1, &quot;paid&quot;)]\nassert position() == 4 and sync_batch() == 0\nprint(result)</code></pre></div>"
      },
      {
        "title": "沿着输出检查三种故障",
        "html": "<div class=\"code-block\"><div class=\"code-top\">text</div><pre><code>中断后 0 0\n已提交位置 2\n已提交位置 4\n[(&#39;A&#39;, 2, &#39;refunded&#39;), (&#39;B&#39;, 1, &#39;paid&#39;)]</code></pre></div><p>第一行的两个零分别是持久化游标和目标行数。在第一笔 INSERT 之后抛出异常，连接上下文回滚了这次事务。重试从位置 0 开始，所以订单 A 和 B 都能写进去。如果先单独提交游标，随后写订单失败，重试就会跨过还没落库的记录。</p>\n<p>第二批中，位置 3 把 A 更新为版本 2。位置 4 又带来版本 1，UPSERT 的 WHERE 条件保留了退款状态，同时本批仍然把游标推进到 4。可以把版本判断删掉再跑一次，最后的断言会指出旧付款事件覆盖了退款。最后一次空批返回 0，因此调度器可以安全地在稍后继续轮询。</p>\n"
      },
      {
        "title": "搬到真实流水线前要确认什么",
        "html": "<p>先向源系统确认“已提交位置”的语义。普通自增主键可能在事务提交之前分配。如果事务甲先拿到 10，事务乙拿到 11 并先提交，按可见最大主键推进到 11 会漏掉随后才提交的 10。数据库 CDC 提供的可恢复日志位置，或队列按分区提供的消费位置，才有适合这种扫描方式的顺序约定。多分区时要为各分区独立保留游标。</p>\n<p>持久化时，把目标表和游标放进同一个支持事务的数据库，并约束同一分区的消费所有权。如果还要发送通知，在同一次事务里插入有唯一事件键的待发送记录，由独立任务发送，并让接收端按事件键去重。订单删除也需要保留带版本的删除标记，否则迟到的旧版本可能重新插入已删除的订单。</p>\n<p>上线后，至少分别观测源端已提交位置、作业已提交位置与最老未处理事件的等待时间。若游标持续前进而退款数量出现偏差，可按订单 ID 比较源端与目标端的最新版本。游标能证明一段日志已经扫描，按业务主键对账才能发现错误的覆盖规则。<a href=\"https://www.sqlite.org/lang_upsert.html\" target=\"_blank\" rel=\"noopener noreferrer\">SQLite UPSERT</a> · <a href=\"https://www.sqlite.org/lang_transaction.html\" target=\"_blank\" rel=\"noopener noreferrer\">SQLite 事务</a></p>\n"
      }
    ],
    "related": [
      "data-quality",
      "flink-time"
    ]
  },
  {
    "id": "post-e9cd09df-dded-442c-be48-3eefff9d2859",
    "title": "RAG 检索评估：用六个问题测出召回与拒答的盲区",
    "desc": "用四份商家手册对比两种词表，逐题计算 Recall@2、MRR@2 和无答案误返回率，找出指标提升后仍然缺失的证据。",
    "topic": "ai",
    "tags": [
      "RAG",
      "检索评估",
      "Recall@k"
    ],
    "markdown": "## 用户说“撤单”，手册写的是“取消订单”\n\n设想你为一个商家知识库做检索增强生成（RAG）。用户问“支持撤单吗”，文档标题是“如何取消订单”。如果检索器没有把操作手册交给模型，后续很难得到有依据的回答。另一个用户问“退款多久到账”，库里恰好只有退款申请流程。这时即使排第一的文档谈到了退款，也没有材料支持给出到账时间。\n\n这两个问题要分开验收：对有答案的问题，前两个候选是否覆盖了需要的证据？对缺少证据的问题，系统能否停下来？下面用四份短文档做一个可手算的例子。它只测检索阶段，全程不调用模型。\n\n## 给每个问题标注所需证据\n\n把“取消订单”和“申请退款”分别存成 A 和 B，因为两份手册分别覆盖付款前和付款后。问题“取消订单或退款分别怎么操作”需要两份文档。仅找回 A 也算命中一次，但证据只齐了一半。文档 C 解释发票，D 解释配送。到账时间、优惠券延期都没有收录，对应的问题用空集合标注。\n\n对有答案的题，Recall@2 是前两名中相关文档数除以该题相关文档总数，然后对各题取平均。MRR@2 取前两名中首个相关结果排名的倒数，没找到记 0，再取平均。对无答案的题，单独记录“仍然返回候选”的比例。三项指标的分母要在报告里写清楚。\n\n## 在同一份题集上跑两种检索\n\n保存为 eval_retrieval.py，运行 `python3 eval_retrieval.py`。文档以人工列出的词模拟索引字段，查询按子串匹配。每命中一个不同的索引词就加一分，同分按文档编号排序，零分不返回。第二个检索器只多做一步，把业务别名归一化。固定其他条件，就可以逐题解释排名变化。\n\n```python\ndocs = {\n    \"A\": (\"未付款订单可在订单页取消。\", (\"取消订单\", \"未付款\")),\n    \"B\": (\"付款后可在售后页申请退款。\", (\"退款\", \"售后\")),\n    \"C\": (\"电子发票可在开票记录中下载。\", (\"发票\", \"开票\")),\n    \"D\": (\"配送进度可在物流详情页查询。\", (\"配送\", \"物流\")),\n}\ncases = [\n    (\"支持撤单吗\", {\"A\"}),\n    (\"售后如何退款\", {\"B\"}),\n    (\"取消订单或退款分别怎么操作\", {\"A\", \"B\"}),\n    (\"电子票据在哪里下载\", {\"C\"}),\n    (\"退款多久到账\", set()),\n    (\"优惠券能延期吗\", set()),\n]\naliases = {\"撤单\": \"取消订单\", \"电子票据\": \"发票\"}\n\ndef retrieve(query, vocabulary):\n    for term, canonical in vocabulary.items():\n        query = query.replace(term, canonical)\n    scores = []\n    for doc_id, (_, keywords) in docs.items():\n        score = sum(word in query for word in keywords)\n        if score:\n            scores.append((score, doc_id))\n    scores.sort(key=lambda item: (-item[0], item[1]))\n    return [doc_id for _, doc_id in scores[:2]]\n\ndef evaluate(vocabulary):\n    recalls, reciprocal_ranks, false_returns = [], [], []\n    for question, gold in cases:\n        ranked = retrieve(question, vocabulary)\n        print(question, \"→\", \" \".join(ranked) or \"∅\")\n        if gold:\n            recalls.append(len(gold.intersection(ranked)) / len(gold))\n            rank = next((i for i, doc in enumerate(ranked, 1) if doc in gold), 0)\n            reciprocal_ranks.append(1 / rank if rank else 0)\n        else:\n            false_returns.append(bool(ranked))\n    return tuple(sum(values) / len(values) for values in\n                 (recalls, reciprocal_ranks, false_returns))\n\nfor label, vocabulary in [(\"原始词表\", {}), (\"加入别名\", aliases)]:\n    recall, mrr, false_rate = evaluate(vocabulary)\n    print(f\"{label} Recall@2={recall:.2f} MRR@2={mrr:.2f} 无答案误返回率={false_rate:.2f}\")\n```\n\n## 哪两道题变好了，哪一道仍会误导用户\n\n两行汇总输出如下。程序还会逐题打印返回的文档编号，便于核查每项得分的来源。\n\n```text\n原始词表 Recall@2=0.50 MRR@2=0.50 无答案误返回率=0.50\n加入别名 Recall@2=1.00 MRR@2=1.00 无答案误返回率=0.50\n```\n\n基线找回了“售后如何退款”和同时询问两种操作的证据。别名让“撤单”找到 A、“电子票据”找到 C，因此四道有答案题的平均召回从 0.50 增至 1.00。两道无答案题中，“优惠券能延期吗”始终返回空集，“退款多久到账”始终返回 B，误返回率维持在 1/2。它说明下游会看到一条缺少时效信息的材料；是否真的编造天数，要在生成阶段另测。\n\n可以做一次有针对性的改动：把返回数量从 2 改为 1，再使用别名词表。双证据问题将只返回 A，它的召回从 1 降为 1/2，四题的平均召回随之降为 0.875，MRR 却仍是 1。对于必须拼齐多份证据的问题，单看第一条相关结果会漏掉这种退化。\n\n## 把这个实验换成自己的知识库\n\n先冻结一份语料快照，让标注人给问题圈出能够支持回答的段落。将同一意图的改写放在同一组，再按组划分开发集和留出的测试集。用开发集补别名、选切块长度和拒答阈值，定稿后才跑测试集。上面的别名针对已知题目编写，分数只用于检查实现；估计新问题上的效果需要独立样本。\n\n对频繁误返回的意图，先检查文档里是否真的有答案。例如，业务方若已有正式的到账时效说明，可以补充来源并更新标注。如果时效随渠道变化、知识库没有可靠依据，就在交给模型之前检查候选段落能否支持该时间承诺，必要时请求用户补充渠道或提示资料不足。\n\n最后记录每题的查询、文档版本、相关段落、候选排名与检索耗时。在同一批题上替换关键词检索、向量检索或重排器，分别查看多证据题与无答案题的退化案例，再决定是否值得增加延迟和成本。[斯坦福《信息检索导论》评估章节](https://nlp.stanford.edu/IR-book/html/htmledition/evaluation-in-information-retrieval-1.html) · [BEIR 检索评测论文](https://arxiv.org/abs/2104.08663)\n",
    "revision": "5839dc874efb1b950a2bf247096c54ccfedeb59a41c29bd3f953cfd1dc8ad443",
    "authored": true,
    "level": "原创",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:00:33.535Z",
    "sections": [
      {
        "title": "用户说“撤单”，手册写的是“取消订单”",
        "html": "<p>设想你为一个商家知识库做检索增强生成（RAG）。用户问“支持撤单吗”，文档标题是“如何取消订单”。如果检索器没有把操作手册交给模型，后续很难得到有依据的回答。另一个用户问“退款多久到账”，库里恰好只有退款申请流程。这时即使排第一的文档谈到了退款，也没有材料支持给出到账时间。</p>\n<p>这两个问题要分开验收：对有答案的问题，前两个候选是否覆盖了需要的证据？对缺少证据的问题，系统能否停下来？下面用四份短文档做一个可手算的例子。它只测检索阶段，全程不调用模型。</p>\n"
      },
      {
        "title": "给每个问题标注所需证据",
        "html": "<p>把“取消订单”和“申请退款”分别存成 A 和 B，因为两份手册分别覆盖付款前和付款后。问题“取消订单或退款分别怎么操作”需要两份文档。仅找回 A 也算命中一次，但证据只齐了一半。文档 C 解释发票，D 解释配送。到账时间、优惠券延期都没有收录，对应的问题用空集合标注。</p>\n<p>对有答案的题，Recall@2 是前两名中相关文档数除以该题相关文档总数，然后对各题取平均。MRR@2 取前两名中首个相关结果排名的倒数，没找到记 0，再取平均。对无答案的题，单独记录“仍然返回候选”的比例。三项指标的分母要在报告里写清楚。</p>\n"
      },
      {
        "title": "在同一份题集上跑两种检索",
        "html": "<p>保存为 eval_retrieval.py，运行 <code>python3 eval_retrieval.py</code>。文档以人工列出的词模拟索引字段，查询按子串匹配。每命中一个不同的索引词就加一分，同分按文档编号排序，零分不返回。第二个检索器只多做一步，把业务别名归一化。固定其他条件，就可以逐题解释排名变化。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>docs = {\n    &quot;A&quot;: (&quot;未付款订单可在订单页取消。&quot;, (&quot;取消订单&quot;, &quot;未付款&quot;)),\n    &quot;B&quot;: (&quot;付款后可在售后页申请退款。&quot;, (&quot;退款&quot;, &quot;售后&quot;)),\n    &quot;C&quot;: (&quot;电子发票可在开票记录中下载。&quot;, (&quot;发票&quot;, &quot;开票&quot;)),\n    &quot;D&quot;: (&quot;配送进度可在物流详情页查询。&quot;, (&quot;配送&quot;, &quot;物流&quot;)),\n}\ncases = [\n    (&quot;支持撤单吗&quot;, {&quot;A&quot;}),\n    (&quot;售后如何退款&quot;, {&quot;B&quot;}),\n    (&quot;取消订单或退款分别怎么操作&quot;, {&quot;A&quot;, &quot;B&quot;}),\n    (&quot;电子票据在哪里下载&quot;, {&quot;C&quot;}),\n    (&quot;退款多久到账&quot;, set()),\n    (&quot;优惠券能延期吗&quot;, set()),\n]\naliases = {&quot;撤单&quot;: &quot;取消订单&quot;, &quot;电子票据&quot;: &quot;发票&quot;}\n\ndef retrieve(query, vocabulary):\n    for term, canonical in vocabulary.items():\n        query = query.replace(term, canonical)\n    scores = []\n    for doc_id, (_, keywords) in docs.items():\n        score = sum(word in query for word in keywords)\n        if score:\n            scores.append((score, doc_id))\n    scores.sort(key=lambda item: (-item[0], item[1]))\n    return [doc_id for _, doc_id in scores[:2]]\n\ndef evaluate(vocabulary):\n    recalls, reciprocal_ranks, false_returns = [], [], []\n    for question, gold in cases:\n        ranked = retrieve(question, vocabulary)\n        print(question, &quot;→&quot;, &quot; &quot;.join(ranked) or &quot;∅&quot;)\n        if gold:\n            recalls.append(len(gold.intersection(ranked)) / len(gold))\n            rank = next((i for i, doc in enumerate(ranked, 1) if doc in gold), 0)\n            reciprocal_ranks.append(1 / rank if rank else 0)\n        else:\n            false_returns.append(bool(ranked))\n    return tuple(sum(values) / len(values) for values in\n                 (recalls, reciprocal_ranks, false_returns))\n\nfor label, vocabulary in [(&quot;原始词表&quot;, {}), (&quot;加入别名&quot;, aliases)]:\n    recall, mrr, false_rate = evaluate(vocabulary)\n    print(f&quot;{label} Recall@2={recall:.2f} MRR@2={mrr:.2f} 无答案误返回率={false_rate:.2f}&quot;)</code></pre></div>"
      },
      {
        "title": "哪两道题变好了，哪一道仍会误导用户",
        "html": "<p>两行汇总输出如下。程序还会逐题打印返回的文档编号，便于核查每项得分的来源。</p>\n<div class=\"code-block\"><div class=\"code-top\">text</div><pre><code>原始词表 Recall@2=0.50 MRR@2=0.50 无答案误返回率=0.50\n加入别名 Recall@2=1.00 MRR@2=1.00 无答案误返回率=0.50</code></pre></div><p>基线找回了“售后如何退款”和同时询问两种操作的证据。别名让“撤单”找到 A、“电子票据”找到 C，因此四道有答案题的平均召回从 0.50 增至 1.00。两道无答案题中，“优惠券能延期吗”始终返回空集，“退款多久到账”始终返回 B，误返回率维持在 1/2。它说明下游会看到一条缺少时效信息的材料；是否真的编造天数，要在生成阶段另测。</p>\n<p>可以做一次有针对性的改动：把返回数量从 2 改为 1，再使用别名词表。双证据问题将只返回 A，它的召回从 1 降为 1/2，四题的平均召回随之降为 0.875，MRR 却仍是 1。对于必须拼齐多份证据的问题，单看第一条相关结果会漏掉这种退化。</p>\n"
      },
      {
        "title": "把这个实验换成自己的知识库",
        "html": "<p>先冻结一份语料快照，让标注人给问题圈出能够支持回答的段落。将同一意图的改写放在同一组，再按组划分开发集和留出的测试集。用开发集补别名、选切块长度和拒答阈值，定稿后才跑测试集。上面的别名针对已知题目编写，分数只用于检查实现；估计新问题上的效果需要独立样本。</p>\n<p>对频繁误返回的意图，先检查文档里是否真的有答案。例如，业务方若已有正式的到账时效说明，可以补充来源并更新标注。如果时效随渠道变化、知识库没有可靠依据，就在交给模型之前检查候选段落能否支持该时间承诺，必要时请求用户补充渠道或提示资料不足。</p>\n<p>最后记录每题的查询、文档版本、相关段落、候选排名与检索耗时。在同一批题上替换关键词检索、向量检索或重排器，分别查看多证据题与无答案题的退化案例，再决定是否值得增加延迟和成本。<a href=\"https://nlp.stanford.edu/IR-book/html/htmledition/evaluation-in-information-retrieval-1.html\" target=\"_blank\" rel=\"noopener noreferrer\">斯坦福《信息检索导论》评估章节</a> · <a href=\"https://arxiv.org/abs/2104.08663\" target=\"_blank\" rel=\"noopener noreferrer\">BEIR 检索评测论文</a></p>\n"
      }
    ],
    "related": [
      "rag-engineering",
      "llm-evaluation"
    ]
  },
  {
    "id": "post-934b74ea-82cf-4e96-9fd6-2cebbd097a8c",
    "title": "一笔退款如何改变昨天的成交额",
    "desc": "用 Linux、Git、Python 和 DuckDB 建立本地实验环境，生成输入数据，按下单日和退款日各算一份报表，解释差异。",
    "topic": "data",
    "tags": [
      "DuckDB",
      "SQL",
      "大数据开发技术栈",
      "D01"
    ],
    "markdown": "## 昨天卖出的货，今天退了钱\n12 月 1 日收款 100 元，2 日退款 30 元。财务看资金发生日，日报应分别显示 +100 和 −30。运营按原订单归属日看净成交，重新计算的 1 日报表应显示 70。两张表可以同时正确，差别在日期列与观察截止时间。\n## 在 DuckDB 里改变分组键\n金额用整数分。在 Python 中安装 duckdb 后，把下列查询传给 duckdb.sql。分别按 event_day 和 order_day 聚合，检查两种结果。将 SQL、输入样本和依赖版本一同提交 Git，后续修改退款规则时就有可对照的基线。\n```sql\nWITH cash(order_day,event_day,cents) AS (\n  VALUES ('12-01','12-01',10000), ('12-01','12-02',-3000)\n)\nSELECT event_day, SUM(cents) FROM cash GROUP BY event_day ORDER BY event_day;\n```\n把截止日固定为 1 日后再跑，两个口径的结果都是 100 元。如果历史报表需要重现当时看到的数，还需保存到达时间或输入快照。\n\n[DuckDB SQL](https://duckdb.org/docs/stable/sql/introduction)\n",
    "revision": "816964a022a463e603dcca5e0120f1a06ac547d6759fa5776b1bb372e196e187",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "昨天卖出的货，今天退了钱",
        "html": "<p>12 月 1 日收款 100 元，2 日退款 30 元。财务看资金发生日，日报应分别显示 +100 和 −30。运营按原订单归属日看净成交，重新计算的 1 日报表应显示 70。两张表可以同时正确，差别在日期列与观察截止时间。</p>\n"
      },
      {
        "title": "在 DuckDB 里改变分组键",
        "html": "<p>金额用整数分。在 Python 中安装 duckdb 后，把下列查询传给 duckdb.sql。分别按 event_day 和 order_day 聚合，检查两种结果。将 SQL、输入样本和依赖版本一同提交 Git，后续修改退款规则时就有可对照的基线。</p>\n<div class=\"code-block\"><div class=\"code-top\">sql</div><pre><code>WITH cash(order_day,event_day,cents) AS (\n  VALUES (&#39;12-01&#39;,&#39;12-01&#39;,10000), (&#39;12-01&#39;,&#39;12-02&#39;,-3000)\n)\nSELECT event_day, SUM(cents) FROM cash GROUP BY event_day ORDER BY event_day;</code></pre></div><p>把截止日固定为 1 日后再跑，两个口径的结果都是 100 元。如果历史报表需要重现当时看到的数，还需保存到达时间或输入快照。</p>\n<p><a href=\"https://duckdb.org/docs/stable/sql/introduction\" target=\"_blank\" rel=\"noopener noreferrer\">DuckDB SQL</a></p>\n"
      }
    ],
    "related": [
      "post-09e43f44-87b8-4675-a36e-15b68da8d207"
    ]
  },
  {
    "id": "post-09e43f44-87b8-4675-a36e-15b68da8d207",
    "title": "同一份订单表，为什么两段 SQL 算出不同的金额",
    "desc": "用 PostgreSQL 练习 JOIN、NULL、CTE 和窗口函数，定位一对多关联造成的金额翻倍。",
    "topic": "data",
    "tags": [
      "PostgreSQL",
      "SQL",
      "大数据开发技术栈",
      "D02"
    ],
    "markdown": "## 一次 JOIN 怎样把 100 元变成 200 元\n订单 O1 有两件商品，一张付款单金额为 100。付款表与商品行按订单号关联后会出现两行 100。用 DISTINCT 去掉相同金额又会误伤两笔金额相同的真实付款。检查连接前后每个订单有几行，比先改聚合函数更直接。\n## 在关联前恢复相同粒度\n```sql\nWITH paid(order_id,amount) AS (VALUES ('O1',100)),\nitems(order_id,sku) AS (VALUES ('O1','A'),('O1','B')),\nqty AS (SELECT order_id, count(*) AS n FROM items GROUP BY order_id)\nSELECT p.order_id,p.amount,coalesce(q.n,0) AS items\nFROM paid p LEFT JOIN qty q USING(order_id);\n```\n结果应是一行 O1、100、2。要算品类收入，需要额外定义金额分摊规则。如果还要选取每笔付款最后一次状态，用 ROW_NUMBER 按付款号分区，在版本相同时再按稳定的来源位置排序。\n\n[PostgreSQL](https://www.postgresql.org/docs/current/)\n",
    "revision": "f57a14db3678fcc9c475acb69e5b006e19ad328a481c9dd05527c494c067e6a9",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一次 JOIN 怎样把 100 元变成 200 元",
        "html": "<p>订单 O1 有两件商品，一张付款单金额为 100。付款表与商品行按订单号关联后会出现两行 100。用 DISTINCT 去掉相同金额又会误伤两笔金额相同的真实付款。检查连接前后每个订单有几行，比先改聚合函数更直接。</p>\n"
      },
      {
        "title": "在关联前恢复相同粒度",
        "html": "<div class=\"code-block\"><div class=\"code-top\">sql</div><pre><code>WITH paid(order_id,amount) AS (VALUES (&#39;O1&#39;,100)),\nitems(order_id,sku) AS (VALUES (&#39;O1&#39;,&#39;A&#39;),(&#39;O1&#39;,&#39;B&#39;)),\nqty AS (SELECT order_id, count(*) AS n FROM items GROUP BY order_id)\nSELECT p.order_id,p.amount,coalesce(q.n,0) AS items\nFROM paid p LEFT JOIN qty q USING(order_id);</code></pre></div><p>结果应是一行 O1、100、2。要算品类收入，需要额外定义金额分摊规则。如果还要选取每笔付款最后一次状态，用 ROW_NUMBER 按付款号分区，在版本相同时再按稳定的来源位置排序。</p>\n<p><a href=\"https://www.postgresql.org/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">PostgreSQL</a></p>\n"
      }
    ],
    "related": [
      "post-89372fdc-42b5-40b8-ab39-c7f26f1b698c"
    ]
  },
  {
    "id": "post-89372fdc-42b5-40b8-ab39-c7f26f1b698c",
    "title": "数仓建模先定粒度：订单、订单行还是支付单",
    "desc": "设计事实表、维度表与 SCD2，验证商品类目变更后历史报表的归属。",
    "topic": "data",
    "tags": [
      "数仓建模",
      "SCD2",
      "大数据开发技术栈",
      "D03"
    ],
    "markdown": "## 退款应该落在哪张事实表\n一笔订单可以拆两次付款，每次付款又能部分退款。订单表适合回答下单人数，支付流水表适合回答实际收款。把退款列塞进订单行会丢掉退款发生时间，也无法描述同一天两次售后。分别保留流水主键，再用订单号关联。\n## 还原交易当时的商品类目\n让商品 P 在 2 日零点从“书籍”迁到“课程”。维度保存两行，前一行 valid_to 等于后一行 valid_from。事实用 sku 相等且 valid_from ≤ paid_at < valid_to 关联。拿 1 日 23:59 和 2 日 00:00 两笔交易验收，两条事实都应只命中一个版本。\n维表迟到时保留未匹配事实与原始业务键，待维表齐备后补关联。每天统计零匹配和多匹配的事实数，两者分别会造成金额消失和膨胀。\n\n[PostgreSQL](https://www.postgresql.org/docs/current/)\n",
    "revision": "0a6725b4bd65910a2101b6d32b2f596a5658427373c455e900833e11f3ea8175",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "退款应该落在哪张事实表",
        "html": "<p>一笔订单可以拆两次付款，每次付款又能部分退款。订单表适合回答下单人数，支付流水表适合回答实际收款。把退款列塞进订单行会丢掉退款发生时间，也无法描述同一天两次售后。分别保留流水主键，再用订单号关联。</p>\n"
      },
      {
        "title": "还原交易当时的商品类目",
        "html": "<p>让商品 P 在 2 日零点从“书籍”迁到“课程”。维度保存两行，前一行 valid_to 等于后一行 valid_from。事实用 sku 相等且 valid_from ≤ paid_at &lt; valid_to 关联。拿 1 日 23:59 和 2 日 00:00 两笔交易验收，两条事实都应只命中一个版本。\n维表迟到时保留未匹配事实与原始业务键，待维表齐备后补关联。每天统计零匹配和多匹配的事实数，两者分别会造成金额消失和膨胀。</p>\n<p><a href=\"https://www.postgresql.org/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">PostgreSQL</a></p>\n"
      }
    ],
    "related": [
      "post-71b687b4-54fa-4b40-8417-a045956e82f8"
    ]
  },
  {
    "id": "post-71b687b4-54fa-4b40-8417-a045956e82f8",
    "title": "从 ODS 到 ADS，把成交额口径落实到表",
    "desc": "用 dbt 编写 DWD 明细、DWS 汇总和 ADS 指标，写出退款、时区与跨日规则。",
    "topic": "data",
    "tags": [
      "dbt",
      "指标口径",
      "大数据开发技术栈",
      "D04"
    ],
    "markdown": "## 一张金额表经历哪几次变换\nODS 保存原始状态和采集位置。DWD 把成功支付和完成退款变为带符号的流水，一行只代表一次业务动作。DWS 按商户和业务日聚合，ADS 再选择看板需要的窗口。每层有确定的主键，回查一笔差异时能沿主键找回原始记录。\n## 用一笔跨午夜付款测试模型\n在 dbt seed 中放入 UTC 时间 16:05 的一笔付款，上海时区应计入次日。加入一条退款回执的重复投递，DWD 应只产生一笔负向流水。用 ref 引用上游模型，分别对明细主键做 unique 和 not_null 测试。\n\n增量模型重跑时要覆盖受影响的业务日。若今天补到的事件归属上周，单纯重算今天的 ADS 仍会留下错误。记录输入快照、模型版本、受影响日期，才能解释同一报表两次出数的差额。\n\n[dbt](https://docs.getdbt.com/docs)\n",
    "revision": "af073ff0e6a05cd2b188ee86603db74975b0b1fa04a703aeb9c5ac541983488f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一张金额表经历哪几次变换",
        "html": "<p>ODS 保存原始状态和采集位置。DWD 把成功支付和完成退款变为带符号的流水，一行只代表一次业务动作。DWS 按商户和业务日聚合，ADS 再选择看板需要的窗口。每层有确定的主键，回查一笔差异时能沿主键找回原始记录。</p>\n"
      },
      {
        "title": "用一笔跨午夜付款测试模型",
        "html": "<p>在 dbt seed 中放入 UTC 时间 16:05 的一笔付款，上海时区应计入次日。加入一条退款回执的重复投递，DWD 应只产生一笔负向流水。用 ref 引用上游模型，分别对明细主键做 unique 和 not_null 测试。</p>\n<p>增量模型重跑时要覆盖受影响的业务日。若今天补到的事件归属上周，单纯重算今天的 ADS 仍会留下错误。记录输入快照、模型版本、受影响日期，才能解释同一报表两次出数的差额。</p>\n<p><a href=\"https://docs.getdbt.com/docs\" target=\"_blank\" rel=\"noopener noreferrer\">dbt</a></p>\n"
      }
    ],
    "related": [
      "post-705fa8d4-309d-4bc8-92df-63cec150ef25"
    ]
  },
  {
    "id": "post-88ee9f92-2d95-4fcc-9990-ee9020881371",
    "title": "HDFS、YARN 与 MapReduce 如何跑完一次聚合",
    "desc": "追踪一个作业的块、副本、容器与 Shuffle，定位慢任务所在阶段。",
    "topic": "data",
    "tags": [
      "Hadoop",
      "HDFS",
      "YARN",
      "大数据开发技术栈",
      "D06"
    ],
    "markdown": "## 从读取块到归并结果\n把两份含有相同商家编号的订单文件放进 HDFS。Map 任务按输入切片读取并输出商家和金额，分区器把同一商家的中间结果送入同一个 Reducer。YARN 分配执行容器，HDFS 副本提供可用的数据位置。文件块、输入切片、容器三者承担不同职责。\n## 找到耗时落在哪一段\n先看作业历史中的 map 输出字节、reduce shuffle 字节和各任务时长。若大部分 Reducer 很快结束，单个 Reducer 却读取大量数据，增加机器后该商家的所有记录仍去同一分区。对可结合的求和先做局部聚合；平均数要传递和与计数，直接平均各分片的均值会在分片大小不等时偏离。\n\n[Apache Hadoop](https://hadoop.apache.org/docs/stable/)\n",
    "revision": "502ee2a722cdb1677cac539aa35b8fd0a35692b800fae45e8e84bf49fd140e50",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "从读取块到归并结果",
        "html": "<p>把两份含有相同商家编号的订单文件放进 HDFS。Map 任务按输入切片读取并输出商家和金额，分区器把同一商家的中间结果送入同一个 Reducer。YARN 分配执行容器，HDFS 副本提供可用的数据位置。文件块、输入切片、容器三者承担不同职责。</p>\n"
      },
      {
        "title": "找到耗时落在哪一段",
        "html": "<p>先看作业历史中的 map 输出字节、reduce shuffle 字节和各任务时长。若大部分 Reducer 很快结束，单个 Reducer 却读取大量数据，增加机器后该商家的所有记录仍去同一分区。对可结合的求和先做局部聚合；平均数要传递和与计数，直接平均各分片的均值会在分片大小不等时偏离。</p>\n<p><a href=\"https://hadoop.apache.org/docs/stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Hadoop</a></p>\n"
      }
    ],
    "related": [
      "post-d811e122-32ef-4af9-8955-e7b41d10e08d"
    ]
  },
  {
    "id": "post-d811e122-32ef-4af9-8955-e7b41d10e08d",
    "title": "Hive 的表删了，文件还在吗",
    "desc": "创建内部表和外部表，检查 Metastore、分区目录与分区裁剪效果。",
    "topic": "data",
    "tags": [
      "Hive",
      "Metastore",
      "大数据开发技术栈",
      "D07"
    ],
    "markdown": "## 表名、分区和文件是三种对象\n在测试目录准备两个 dt 分区，各写入一条记录。外部表把目录、列定义和分区信息登记进 Metastore。只把第二个目录复制过去，依赖目录注册的 Hive 表可能只返回第一天。先比较 SHOW PARTITIONS 与实际目录，再判断缺失的是注册信息还是数据。\n## 验证删表的实际影响\n建两张隔离的测试表，检查 DESCRIBE FORMATTED 中的 Table Type、Location 和表属性。普通外部表删除定义后通常保留文件；外部表开启清除数据的属性时行为可能改变。托管表的数据生命周期由引擎管理。用临时副本分别删表并列出目录，不在共享源目录上做这个实验。\n对于带 dt 谓词的查询，查看 EXPLAIN 中实际选中的分区。对分区列包一层转换时，应重新确认引擎是否还能裁剪。\n\n[Apache Hive](https://hive.apache.org/docs/latest/)\n",
    "revision": "f6aac4c43d676bacdb3e7ad3b232ef7a707c57d54ca470a2c7c02c53d338311c",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "表名、分区和文件是三种对象",
        "html": "<p>在测试目录准备两个 dt 分区，各写入一条记录。外部表把目录、列定义和分区信息登记进 Metastore。只把第二个目录复制过去，依赖目录注册的 Hive 表可能只返回第一天。先比较 SHOW PARTITIONS 与实际目录，再判断缺失的是注册信息还是数据。</p>\n"
      },
      {
        "title": "验证删表的实际影响",
        "html": "<p>建两张隔离的测试表，检查 DESCRIBE FORMATTED 中的 Table Type、Location 和表属性。普通外部表删除定义后通常保留文件；外部表开启清除数据的属性时行为可能改变。托管表的数据生命周期由引擎管理。用临时副本分别删表并列出目录，不在共享源目录上做这个实验。\n对于带 dt 谓词的查询，查看 EXPLAIN 中实际选中的分区。对分区列包一层转换时，应重新确认引擎是否还能裁剪。</p>\n<p><a href=\"https://hive.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Hive</a></p>\n"
      }
    ],
    "related": [
      "post-88fae3d1-4e96-492c-9e0d-0ff6aab4635c"
    ]
  },
  {
    "id": "post-88fae3d1-4e96-492c-9e0d-0ff6aab4635c",
    "title": "一条查询需要读多少字节",
    "desc": "用同一批数据对照 CSV、Parquet、ORC 的列裁剪、压缩与行组统计，记录扫描量。",
    "topic": "data",
    "tags": [
      "Parquet",
      "ORC",
      "大数据开发技术栈",
      "D08"
    ],
    "markdown": "## 扫描字节从哪里省下来\n取同一份订单数据，保留时间、商户、金额和长文本备注，分别写成 CSV、Parquet 与 ORC。只求金额时，列式文件可以跳过整段备注。日期有局部顺序时，Parquet 行组或 ORC 条带的统计信息还可以排除不相交的数据区间。\n## 控制文件大小再比较\n分别运行全列导出、单列求和和单日过滤。固定行数、压缩选项、文件数量及缓存条件，记录物理扫描字节、解压 CPU 和执行时间。再打乱行序重写，观察 min/max 范围变宽后过滤效果的变化。若文件很小，打开文件和读取元数据的耗时会主导结果。\n\n[Apache Parquet](https://parquet.apache.org/docs/)\n",
    "revision": "0bb74f506dff585c549b1a824dd16bd793657b6922d2d5863d9e0bd1d4fba1cd",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "扫描字节从哪里省下来",
        "html": "<p>取同一份订单数据，保留时间、商户、金额和长文本备注，分别写成 CSV、Parquet 与 ORC。只求金额时，列式文件可以跳过整段备注。日期有局部顺序时，Parquet 行组或 ORC 条带的统计信息还可以排除不相交的数据区间。</p>\n"
      },
      {
        "title": "控制文件大小再比较",
        "html": "<p>分别运行全列导出、单列求和和单日过滤。固定行数、压缩选项、文件数量及缓存条件，记录物理扫描字节、解压 CPU 和执行时间。再打乱行序重写，观察 min/max 范围变宽后过滤效果的变化。若文件很小，打开文件和读取元数据的耗时会主导结果。</p>\n<p><a href=\"https://parquet.apache.org/docs/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Parquet</a></p>\n"
      }
    ],
    "related": [
      "post-0d31b016-d5d7-4fda-8a56-aa820beb7e5e"
    ]
  },
  {
    "id": "post-0d31b016-d5d7-4fda-8a56-aa820beb7e5e",
    "title": "对象存储上的分区与小文件",
    "desc": "在 S3 兼容存储上比较按小时和按天分区，记录文件数量、请求数与合并效果。",
    "topic": "data",
    "tags": [
      "对象存储",
      "分区",
      "大数据开发技术栈",
      "D09"
    ],
    "markdown": "## 按小时分区的隐含成本\n每天 24 个小时，每小时再按 500 个商户落文件，即使每个组合只有一个文件，也可能一天产生 12000 个对象。按商户点查时目录细分有帮助，但按天汇总需要大量打开请求。对象大小、并发连接与请求费用都参与这笔账。\n## 为同一访问模式重写一次\n在 S3 兼容的测试桶内分别生成日分区和小时分区，记录每个布局的文件大小分位数。对比单小时过滤和全日聚合时的文件数与实际传输字节。合并小文件时写到新位置，通过表格式原子发布新快照，再按保留期回收旧文件，避免读者在重写期间读到半份结果。\n\n[Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html)\n",
    "revision": "4c71859b42b852f4318946166cdf52d8b4d2e81ebef7584311084841609fa0dd",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "按小时分区的隐含成本",
        "html": "<p>每天 24 个小时，每小时再按 500 个商户落文件，即使每个组合只有一个文件，也可能一天产生 12000 个对象。按商户点查时目录细分有帮助，但按天汇总需要大量打开请求。对象大小、并发连接与请求费用都参与这笔账。</p>\n"
      },
      {
        "title": "为同一访问模式重写一次",
        "html": "<p>在 S3 兼容的测试桶内分别生成日分区和小时分区，记录每个布局的文件大小分位数。对比单小时过滤和全日聚合时的文件数与实际传输字节。合并小文件时写到新位置，通过表格式原子发布新快照，再按保留期回收旧文件，避免读者在重写期间读到半份结果。</p>\n<p><a href=\"https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html\" target=\"_blank\" rel=\"noopener noreferrer\">Amazon S3</a></p>\n"
      }
    ],
    "related": [
      "post-86afb052-9376-4635-9198-b8b1879d2e55"
    ]
  },
  {
    "id": "post-86afb052-9376-4635-9198-b8b1879d2e55",
    "title": "从 MySQL 首次全量导入，到第二天的增量抽取",
    "desc": "用 DataX 设计切分键与批量写入，用 SeaTunnel 对照连接器配置，拿主键与金额对账。",
    "topic": "data",
    "tags": [
      "DataX",
      "SeaTunnel",
      "大数据开发技术栈",
      "D10"
    ],
    "markdown": "## 并行抽取需要一致的观察边界\n用整数主键范围将全量任务分片。各分片独立开始查询，在源表持续更新时可能观察到不同时刻的值。实验先冻结写入或使用已确认的一致性快照，记录起点和终点，再比较 DataX 或 SeaTunnel 的并行度对源库连接、读 I/O 和批写吞吐的影响。\n## 第二天怎样只取变化的行\n若源库保证更新时间随每次变更递增记录，用半开区间扫描并按目标主键 UPSERT。多个订单时间相同，分页需要同时按时间和主键排序。构造一次重试、一笔物理删除和一次迟提交，检查逐键差异。普通时间戳拉取看不见已删除行；需要删除日志、软删除字段或 CDC 才能补齐。\n\n[DataX](https://github.com/alibaba/DataX)\n",
    "revision": "3828a2593d0c37006822b103eab9e236b73e35b2532c985fd6c64fbdc70cb9c1",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "并行抽取需要一致的观察边界",
        "html": "<p>用整数主键范围将全量任务分片。各分片独立开始查询，在源表持续更新时可能观察到不同时刻的值。实验先冻结写入或使用已确认的一致性快照，记录起点和终点，再比较 DataX 或 SeaTunnel 的并行度对源库连接、读 I/O 和批写吞吐的影响。</p>\n"
      },
      {
        "title": "第二天怎样只取变化的行",
        "html": "<p>若源库保证更新时间随每次变更递增记录，用半开区间扫描并按目标主键 UPSERT。多个订单时间相同，分页需要同时按时间和主键排序。构造一次重试、一笔物理删除和一次迟提交，检查逐键差异。普通时间戳拉取看不见已删除行；需要删除日志、软删除字段或 CDC 才能补齐。</p>\n<p><a href=\"https://github.com/alibaba/DataX\" target=\"_blank\" rel=\"noopener noreferrer\">DataX</a></p>\n"
      }
    ],
    "related": [
      "post-269c46a5-8454-4e63-b614-09ccc7bb1e69"
    ]
  },
  {
    "id": "post-269c46a5-8454-4e63-b614-09ccc7bb1e69",
    "title": "MySQL 全量快照与 binlog 增量采集",
    "desc": "配置 Debezium，解读快照、更新与删除的消息结构，将一张订单表从 MySQL 同步到 Kafka。",
    "topic": "data",
    "tags": [
      "Debezium",
      "MySQL",
      "CDC",
      "大数据开发技术栈",
      "D11"
    ],
    "markdown": "## 读懂一条变更消息\n初始快照里的记录通常带 op=r，后续新增、更新、删除分别用 c、u、d 表示。消息键定位订单，after 给出新行，删除时需要根据键移除目标行。Kafka 中用于日志清理的空值 tombstone 与带删除前镜像的业务事件有不同用途。\n## 核对快照和日志的接缝\n在开启行级 binlog、保留期足够的测试 MySQL 中建带主键的 orders，配置 MySQL connector 的 topic.prefix 和 table.include.list，只订阅该表。启动订阅后依次插入 A、修改 A、删除 A，观察表主题内同一键的事件及 source 位置信息。若快照已读到 A 的旧版，后续变更应把目标推进到删除状态。\n\n记录连接器 offset 与 schema history 的备份策略。丢失历史结构时，只有 binlog 文件名和位置也可能无法正确解码旧记录。\n\n## 用三个事件验证消费分支\n下面的 Python 字典模拟目标表。初始快照 r、更新 u、删除 d 走同一个主键，删除后的空值 tombstone 不应被解析为一条新订单。\n```python\ntarget = {}\nevents = [(\"A\", {\"op\":\"r\",\"after\":{\"cents\":100}}),\n          (\"A\", {\"op\":\"u\",\"after\":{\"cents\":80}}),\n          (\"A\", {\"op\":\"d\",\"after\":None}), (\"A\", None)]\nfor key, envelope in events:\n    if envelope is None:\n        continue\n    if envelope[\"op\"] == \"d\":\n        target.pop(key, None)\n    else:\n        target[key] = envelope[\"after\"]\nassert target == {}\n```\n\n[Debezium MySQL Connector](https://debezium.io/documentation/reference/stable/connectors/mysql.html)\n",
    "revision": "13d0cbf3a51baacc53cebce3b46d7fc6e06119c43968de0e66d5ded078f66b17",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "读懂一条变更消息",
        "html": "<p>初始快照里的记录通常带 op=r，后续新增、更新、删除分别用 c、u、d 表示。消息键定位订单，after 给出新行，删除时需要根据键移除目标行。Kafka 中用于日志清理的空值 tombstone 与带删除前镜像的业务事件有不同用途。</p>\n"
      },
      {
        "title": "核对快照和日志的接缝",
        "html": "<p>在开启行级 binlog、保留期足够的测试 MySQL 中建带主键的 orders，配置 MySQL connector 的 topic.prefix 和 table.include.list，只订阅该表。启动订阅后依次插入 A、修改 A、删除 A，观察表主题内同一键的事件及 source 位置信息。若快照已读到 A 的旧版，后续变更应把目标推进到删除状态。</p>\n<p>记录连接器 offset 与 schema history 的备份策略。丢失历史结构时，只有 binlog 文件名和位置也可能无法正确解码旧记录。</p>\n"
      },
      {
        "title": "用三个事件验证消费分支",
        "html": "<p>下面的 Python 字典模拟目标表。初始快照 r、更新 u、删除 d 走同一个主键，删除后的空值 tombstone 不应被解析为一条新订单。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>target = {}\nevents = [(&quot;A&quot;, {&quot;op&quot;:&quot;r&quot;,&quot;after&quot;:{&quot;cents&quot;:100}}),\n          (&quot;A&quot;, {&quot;op&quot;:&quot;u&quot;,&quot;after&quot;:{&quot;cents&quot;:80}}),\n          (&quot;A&quot;, {&quot;op&quot;:&quot;d&quot;,&quot;after&quot;:None}), (&quot;A&quot;, None)]\nfor key, envelope in events:\n    if envelope is None:\n        continue\n    if envelope[&quot;op&quot;] == &quot;d&quot;:\n        target.pop(key, None)\n    else:\n        target[key] = envelope[&quot;after&quot;]\nassert target == {}</code></pre></div><p><a href=\"https://debezium.io/documentation/reference/stable/connectors/mysql.html\" target=\"_blank\" rel=\"noopener noreferrer\">Debezium MySQL Connector</a></p>\n"
      }
    ],
    "related": [
      "post-69bd3e60-4d3a-4325-9022-c03b1d8fac52",
      "post-bc74146a-2d2b-426d-89c2-c7dc62e22e4c"
    ]
  },
  {
    "id": "post-bc74146a-2d2b-426d-89c2-c7dc62e22e4c",
    "title": "Kafka 消费者重启后从哪里继续",
    "desc": "建 Topic 和消费组，比较两种提交 offset 的时机，观察重放、积压和分区内顺序。",
    "topic": "data",
    "tags": [
      "Kafka",
      "Offset",
      "大数据开发技术栈",
      "D12"
    ],
    "markdown": "## 提交的位置代表下次要读的记录\n某分区读到 40 和 41，全部处理后提交 42。若外部写入已经落地、offset 还没提交就退出，重启可能再次拿到这两条记录。反过来先提交 42 再做外部写入，则进程中断后可能永久跳过尚未落地的数据。\n## 用重平衡验证交接\n建两个分区，用订单号作为 key，将两名消费者加入同一组。中断一名消费者，记录交接前后的分区、已提交位置和目标行。只提交每个分区连续完成的前缀，避免异步任务 41 先完成就跨过尚未成功的 40。监控已消费位置之外，还应看实际写入目标的业务时间。\n\n[Apache Kafka](https://kafka.apache.org/documentation/)\n",
    "revision": "408f04e62450aa4ac7d06007d990f56829ddb21658a225401fbc6550b9b28ad1",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "提交的位置代表下次要读的记录",
        "html": "<p>某分区读到 40 和 41，全部处理后提交 42。若外部写入已经落地、offset 还没提交就退出，重启可能再次拿到这两条记录。反过来先提交 42 再做外部写入，则进程中断后可能永久跳过尚未落地的数据。</p>\n"
      },
      {
        "title": "用重平衡验证交接",
        "html": "<p>建两个分区，用订单号作为 key，将两名消费者加入同一组。中断一名消费者，记录交接前后的分区、已提交位置和目标行。只提交每个分区连续完成的前缀，避免异步任务 41 先完成就跨过尚未成功的 40。监控已消费位置之外，还应看实际写入目标的业务时间。</p>\n<p><a href=\"https://kafka.apache.org/documentation/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Kafka</a></p>\n"
      }
    ],
    "related": [
      "post-68472a36-8559-4ab6-bbcb-cc21d8a5157a"
    ]
  },
  {
    "id": "post-68472a36-8559-4ab6-bbcb-cc21d8a5157a",
    "title": "上游加了一个字段，历史消费者还能读吗",
    "desc": "用 Avro 和 Schema Registry 实验新增可选字段与不兼容改名，记录兼容性检查结果。",
    "topic": "data",
    "tags": [
      "Avro",
      "Schema",
      "大数据开发技术栈",
      "D13"
    ],
    "markdown": "## 兼容性有读取方向\n旧记录只有订单号和金额，新消费者希望读取币种。给新增字段提供符合业务约定的默认值，新 reader 才能在旧 writer 写下的消息里补齐它。若历史订单涉及多币种，统一补 CNY 即使通过类型检查也会产生语义错误。\n## 做一次双向回放\n准备旧、新 writer 各写一条消息，用两个 reader 分别读取，形成四种组合。对照 Registry 的 BACKWARD、FORWARD 和 FULL 策略解释哪一方向受保护；需要保护更早历史时检查 transitive 设置。字段改名先引入别名或迁移期双写，再回放历史样本，验证消费者得到的金额和单位。\n\n[Apache Avro](https://avro.apache.org/docs/current/specification/)\n",
    "revision": "bb91ae90040c8b29ae32b65869c85140a3bdbb81ac5e8d1ac0a4c31347ff5a72",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "兼容性有读取方向",
        "html": "<p>旧记录只有订单号和金额，新消费者希望读取币种。给新增字段提供符合业务约定的默认值，新 reader 才能在旧 writer 写下的消息里补齐它。若历史订单涉及多币种，统一补 CNY 即使通过类型检查也会产生语义错误。</p>\n"
      },
      {
        "title": "做一次双向回放",
        "html": "<p>准备旧、新 writer 各写一条消息，用两个 reader 分别读取，形成四种组合。对照 Registry 的 BACKWARD、FORWARD 和 FULL 策略解释哪一方向受保护；需要保护更早历史时检查 transitive 设置。字段改名先引入别名或迁移期双写，再回放历史样本，验证消费者得到的金额和单位。</p>\n<p><a href=\"https://avro.apache.org/docs/current/specification/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Avro</a></p>\n"
      }
    ],
    "related": [
      "post-ae3b5810-6422-4f99-b730-3003ff16dc15"
    ]
  },
  {
    "id": "post-ae3b5810-6422-4f99-b730-3003ff16dc15",
    "title": "从执行计划定位一次慢查询",
    "desc": "用 EXPLAIN 检查扫描、过滤、基数估计和 Join，比较改写前后的实际行数。",
    "topic": "data",
    "tags": [
      "PostgreSQL",
      "执行计划",
      "大数据开发技术栈",
      "D14"
    ],
    "markdown": "## 从第一个估错的节点看起\n订单表有大量历史记录，某商家最近一天只有十笔。若优化器估计返回十万行，可能选择全表扫描和 Hash Join。读 EXPLAIN (ANALYZE, BUFFERS) 时顺着子节点向上找，比较 estimated rows、actual rows 和 loops；循环节点显示的单次平均行数需要结合 loops 理解。\n## 用单变量实验判断索引价值\n在测试数据上先更新统计信息，再单独增加 (merchant_id, paid_at) 联合索引，运行同样的日期区间。记录命中页、读取页、扫描后丢弃行数。只看总耗时容易把第二次运行的热缓存当成优化。ANALYZE 会实际执行语句，诊断实验选只读查询。\n\n[PostgreSQL](https://www.postgresql.org/docs/current/)\n",
    "revision": "626316737bfbb0a8a5d9d3c33d51264d11380011c7dae8eaf825b05fa0194f58",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "从第一个估错的节点看起",
        "html": "<p>订单表有大量历史记录，某商家最近一天只有十笔。若优化器估计返回十万行，可能选择全表扫描和 Hash Join。读 EXPLAIN (ANALYZE, BUFFERS) 时顺着子节点向上找，比较 estimated rows、actual rows 和 loops；循环节点显示的单次平均行数需要结合 loops 理解。</p>\n"
      },
      {
        "title": "用单变量实验判断索引价值",
        "html": "<p>在测试数据上先更新统计信息，再单独增加 (merchant_id, paid_at) 联合索引，运行同样的日期区间。记录命中页、读取页、扫描后丢弃行数。只看总耗时容易把第二次运行的热缓存当成优化。ANALYZE 会实际执行语句，诊断实验选只读查询。</p>\n<p><a href=\"https://www.postgresql.org/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">PostgreSQL</a></p>\n"
      }
    ],
    "related": [
      "post-63114b83-8be8-4f16-8ebe-902d3bd73b2b"
    ]
  },
  {
    "id": "post-63114b83-8be8-4f16-8ebe-902d3bd73b2b",
    "title": "用 PySpark 完成第一条离线订单管道",
    "desc": "从 DataFrame、Spark SQL 到 Stage 和 Task，把明细写成按日分区的结果表。",
    "topic": "data",
    "tags": [
      "PySpark",
      "Spark",
      "大数据开发技术栈",
      "D15"
    ],
    "markdown": "## 在一个 DataFrame 中确定粒度\n假设每行是一笔已去重的资金流水，金额以分计。一条付款和一条退款可以属于同一订单。按业务日与商户分组求和即可得到净额；若输入是订单状态快照，则要先从状态恢复流水，否则多次更新会多次计入。\n```python\nfrom pyspark.sql import functions as F\nevents = spark.createDataFrame([(\"12-01\",\"A\",10000),(\"12-01\",\"A\",-3000)],\n                               [\"day\",\"merchant\",\"cents\"])\ndaily = events.groupBy(\"day\",\"merchant\").agg(F.sum(\"cents\").alias(\"net\"))\ndaily.explain(\"formatted\")\ndaily.show()\n```\n## 找出触发计算的动作\n在已有 SparkSession 的 pyspark shell 运行示例，A 应得到 7000。查看 Exchange 前后的局部与最终聚合。把 daily 写入独立输出目录并按 day 分区，再读回校验；分区列必须保留年份才能用于跨年度的真实日报。\n\n[Apache Spark](https://spark.apache.org/docs/latest/)\n",
    "revision": "09edc3a3081200a13161a5454f877ad4169ca7d9ee8b86549a7385e9aa2d966a",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "在一个 DataFrame 中确定粒度",
        "html": "<p>假设每行是一笔已去重的资金流水，金额以分计。一条付款和一条退款可以属于同一订单。按业务日与商户分组求和即可得到净额；若输入是订单状态快照，则要先从状态恢复流水，否则多次更新会多次计入。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>from pyspark.sql import functions as F\nevents = spark.createDataFrame([(&quot;12-01&quot;,&quot;A&quot;,10000),(&quot;12-01&quot;,&quot;A&quot;,-3000)],\n                               [&quot;day&quot;,&quot;merchant&quot;,&quot;cents&quot;])\ndaily = events.groupBy(&quot;day&quot;,&quot;merchant&quot;).agg(F.sum(&quot;cents&quot;).alias(&quot;net&quot;))\ndaily.explain(&quot;formatted&quot;)\ndaily.show()</code></pre></div>"
      },
      {
        "title": "找出触发计算的动作",
        "html": "<p>在已有 SparkSession 的 pyspark shell 运行示例，A 应得到 7000。查看 Exchange 前后的局部与最终聚合。把 daily 写入独立输出目录并按 day 分区，再读回校验；分区列必须保留年份才能用于跨年度的真实日报。</p>\n<p><a href=\"https://spark.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Spark</a></p>\n"
      }
    ],
    "related": [
      "post-65ce77eb-c20c-4b5e-83ef-d9b14e641b2e"
    ]
  },
  {
    "id": "post-65ce77eb-c20c-4b5e-83ef-d9b14e641b2e",
    "title": "Spark Join、数据倾斜与自适应执行",
    "desc": "读取物理计划和 Spark UI，对照广播 Join、Shuffle Join 与 AQE，找出热点键对分区大小的影响。",
    "topic": "data",
    "tags": [
      "Spark",
      "AQE",
      "大数据开发技术栈",
      "D16"
    ],
    "markdown": "## Join 策略决定谁搬数据\n两张大表按同一键连接通常需要重分区和排序。维表足够小时广播可绕过大表 Shuffle，但每个执行器都需要容纳广播副本。磁盘上压缩后的文件大小不能直接当成执行时哈希表占用。\n## 读懂最后那个慢 Task\n在同一输入上把某个商家占比从均匀调整到一半，用 Spark UI 比较分区 Shuffle Read 的中位数和最大值。开启 AQE 后同时检查最终物理计划和运行指标，确认热点分区是否真的发生拆分。若每个分区都慢且普遍 spill，应先检查容量和行宽；仅拆分一个热门键通常无法缓解整体内存压力。\n\n[Apache Spark](https://spark.apache.org/docs/latest/)\n",
    "revision": "45e756c04ee25b03fadc80467d26200c5d8f2382732a2a7cad68add8e6f1bcd0",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "Join 策略决定谁搬数据",
        "html": "<p>两张大表按同一键连接通常需要重分区和排序。维表足够小时广播可绕过大表 Shuffle，但每个执行器都需要容纳广播副本。磁盘上压缩后的文件大小不能直接当成执行时哈希表占用。</p>\n"
      },
      {
        "title": "读懂最后那个慢 Task",
        "html": "<p>在同一输入上把某个商家占比从均匀调整到一半，用 Spark UI 比较分区 Shuffle Read 的中位数和最大值。开启 AQE 后同时检查最终物理计划和运行指标，确认热点分区是否真的发生拆分。若每个分区都慢且普遍 spill，应先检查容量和行宽；仅拆分一个热门键通常无法缓解整体内存压力。</p>\n<p><a href=\"https://spark.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Spark</a></p>\n"
      }
    ],
    "related": [
      "post-9897f8df-1bed-43d0-a0b9-544b8b39d9ce",
      "post-2358e87f-5ed8-49c1-bcf9-2a3cff95652c"
    ]
  },
  {
    "id": "post-2358e87f-5ed8-49c1-bcf9-2a3cff95652c",
    "title": "Flink 的窗口何时出数",
    "desc": "排列一组乱序付款，逐条推算 Watermark、窗口关闭时机与迟到数据去向。",
    "topic": "data",
    "tags": [
      "Flink",
      "Watermark",
      "大数据开发技术栈",
      "D17"
    ],
    "markdown": "## 按到达顺序手推一个窗口\n窗口为 [10:00,10:05)，收到的事件时间依次是 10:01、10:04、10:02。虽然最后一条到得晚，三条仍属于同一窗口。在事件时间模型里，窗口何时触发取决于算子看到的 Watermark 是否越过触发时间。\n## 找出不向前走的输入\n两个活跃分区分别给出 10:09 和 10:03 的 Watermark，下游通常只能采用两者的较小值。若第二个分区长期无数据，可配置空闲检测；恢复输入后该分区可能带来迟到记录。用一笔 10:02 的迟到退款观察允许迟到、侧输出与最终对账，各自对应多少状态保留时间和业务更正成本。\n\n[Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/)\n",
    "revision": "2cab626b9c94601b9cb7e744dd1d1b23aafb60303173090b717c60fa32e9cfea",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "按到达顺序手推一个窗口",
        "html": "<p>窗口为 [10:00,10:05)，收到的事件时间依次是 10:01、10:04、10:02。虽然最后一条到得晚，三条仍属于同一窗口。在事件时间模型里，窗口何时触发取决于算子看到的 Watermark 是否越过触发时间。</p>\n"
      },
      {
        "title": "找出不向前走的输入",
        "html": "<p>两个活跃分区分别给出 10:09 和 10:03 的 Watermark，下游通常只能采用两者的较小值。若第二个分区长期无数据，可配置空闲检测；恢复输入后该分区可能带来迟到记录。用一笔 10:02 的迟到退款观察允许迟到、侧输出与最终对账，各自对应多少状态保留时间和业务更正成本。</p>\n<p><a href=\"https://nightlies.apache.org/flink/flink-docs-stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Flink</a></p>\n"
      }
    ],
    "related": [
      "post-b1be11db-6459-4de7-934a-c89267a60732"
    ]
  },
  {
    "id": "post-b1be11db-6459-4de7-934a-c89267a60732",
    "title": "Flink 状态、Checkpoint 与作业恢复",
    "desc": "用 Keyed State 实现按订单累计，画出 Barrier、状态快照和源端位置的关系，从最近一次 Checkpoint 恢复计数。",
    "topic": "data",
    "tags": [
      "Flink",
      "Checkpoint",
      "大数据开发技术栈",
      "D18"
    ],
    "markdown": "## 在状态快照上标出输入位置\n以订单号 keyBy，使用 ValueState 保存累计退款分。C0 完成时 A 已累计 3000，源位置指向下一条事件。随后又收到一笔 2000 并更新状态。若下一次快照完成前故障，恢复到 C0 会回到 3000，重放第二条后重新得到 5000。\n## 恢复时必须同时核对输出\nBarrier 随数据流传播，用于协调一致的分布式快照。源能重放、状态可恢复，是作业内恢复的前提。若处理第二条时普通 JDBC 追加已提交，外部表可能再看到一笔 2000。通过测试 Sink 逐笔记录事件 ID、尝试次数与提交结果，同时比较状态和业务流水。给外部系统做幂等写入或使用支持恢复协议的事务 Sink，各有保留期与运维要求。\n\n[Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/)\n",
    "revision": "46066358c1fec8a982734f3b64435797722379069ded4163c81a3d58a8ad2547",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "在状态快照上标出输入位置",
        "html": "<p>以订单号 keyBy，使用 ValueState 保存累计退款分。C0 完成时 A 已累计 3000，源位置指向下一条事件。随后又收到一笔 2000 并更新状态。若下一次快照完成前故障，恢复到 C0 会回到 3000，重放第二条后重新得到 5000。</p>\n"
      },
      {
        "title": "恢复时必须同时核对输出",
        "html": "<p>Barrier 随数据流传播，用于协调一致的分布式快照。源能重放、状态可恢复，是作业内恢复的前提。若处理第二条时普通 JDBC 追加已提交，外部表可能再看到一笔 2000。通过测试 Sink 逐笔记录事件 ID、尝试次数与提交结果，同时比较状态和业务流水。给外部系统做幂等写入或使用支持恢复协议的事务 Sink，各有保留期与运维要求。</p>\n<p><a href=\"https://nightlies.apache.org/flink/flink-docs-stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Flink</a></p>\n"
      }
    ],
    "related": [
      "post-50f56b9a-2d0a-45cf-ac0f-a901b68dd45d",
      "post-706f45d6-276d-4485-a2a3-d020510639e2"
    ]
  },
  {
    "id": "post-706f45d6-276d-4485-a2a3-d020510639e2",
    "title": "用 Flink SQL 关联订单和不断变化的商品价格",
    "desc": "比较事件时间 Temporal Join 与外部维表查询，验证历史价格与当天价格的差异。",
    "topic": "data",
    "tags": [
      "Flink",
      "大数据开发技术栈",
      "D19"
    ],
    "markdown": "## 昨天的订单该用哪天的价格\n商品 P 在 10:00 涨价，09:59 的订单于 10:02 才到。按处理时刻查询当前价格会用到新价。若要还原交易口径，应保留按商品键与生效时间组织的历史版本，左表具备事件时间属性，维表及 Watermark 满足所用连接器要求。\n## 检查两种 Join 的输出\n在 Flink SQL 中事件时间版本关联使用 FOR SYSTEM_TIME AS OF o.rowtime；典型外部 Lookup Join 使用处理时间查当前维表。分别注入旧订单、正常新订单、迟到维度更新，记录命中的版本。如果源系统允许更正很久以前的价格，还要决定重算窗口。结账金额通常以订单确认价为准，目录价格历史只适合解释展示价。\n\n[Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/)\n",
    "revision": "ea1c1f45885b5cc5a34f50a93eef7cb9a84a221fdb4c18286eedd41b858f2388",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "昨天的订单该用哪天的价格",
        "html": "<p>商品 P 在 10:00 涨价，09:59 的订单于 10:02 才到。按处理时刻查询当前价格会用到新价。若要还原交易口径，应保留按商品键与生效时间组织的历史版本，左表具备事件时间属性，维表及 Watermark 满足所用连接器要求。</p>\n"
      },
      {
        "title": "检查两种 Join 的输出",
        "html": "<p>在 Flink SQL 中事件时间版本关联使用 FOR SYSTEM_TIME AS OF o.rowtime；典型外部 Lookup Join 使用处理时间查当前维表。分别注入旧订单、正常新订单、迟到维度更新，记录命中的版本。如果源系统允许更正很久以前的价格，还要决定重算窗口。结账金额通常以订单确认价为准，目录价格历史只适合解释展示价。</p>\n<p><a href=\"https://nightlies.apache.org/flink/flink-docs-stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Flink</a></p>\n"
      }
    ],
    "related": [
      "post-179aa378-7246-451b-b29b-2fc8afe5453d"
    ]
  },
  {
    "id": "post-179aa378-7246-451b-b29b-2fc8afe5453d",
    "title": "Spark Structured Streaming 如何补跑一个微批",
    "desc": "读 Kafka、保存 checkpoint，重启后对账，对比微批与连续事件处理的延迟。",
    "topic": "data",
    "tags": [
      "Structured",
      "大数据开发技术栈",
      "D20"
    ],
    "markdown": "## 微批重试的单位是一个批次\n读取 Kafka 后，Spark 根据 checkpoint 中的进度与提交信息恢复。foreachBatch 会把本批 DataFrame 和 batchId 交给用户代码。若数据库事务成功而调用方随后退出，恢复后同一批的外部输出可能再次发生。\n## 用批标识保护外部写入\n在目标库的一次事务里插入 (query_identity,batch_id) 处理记录并合并该批数据；若唯一键已存在，检查内容一致后跳过。只在同一个逻辑查询和检查点生命周期内解释 batchId。删除检查点后从 0 开始的新查询需要新身份。比较触发间隔时记录每批输入行数、处理时长和端到端延迟；批次越短，固定调度开销占比越高。\n\n[Apache Spark](https://spark.apache.org/docs/latest/)\n",
    "revision": "e707d81571ecfa0aea55be1cd91f8d4bc68a37f01664456c02d4ac97f9aa4c10",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "微批重试的单位是一个批次",
        "html": "<p>读取 Kafka 后，Spark 根据 checkpoint 中的进度与提交信息恢复。foreachBatch 会把本批 DataFrame 和 batchId 交给用户代码。若数据库事务成功而调用方随后退出，恢复后同一批的外部输出可能再次发生。</p>\n"
      },
      {
        "title": "用批标识保护外部写入",
        "html": "<p>在目标库的一次事务里插入 (query_identity,batch_id) 处理记录并合并该批数据；若唯一键已存在，检查内容一致后跳过。只在同一个逻辑查询和检查点生命周期内解释 batchId。删除检查点后从 0 开始的新查询需要新身份。比较触发间隔时记录每批输入行数、处理时长和端到端延迟；批次越短，固定调度开销占比越高。</p>\n<p><a href=\"https://spark.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Spark</a></p>\n"
      }
    ],
    "related": [
      "post-354941a6-6e71-461a-8303-d4f19727188a"
    ]
  },
  {
    "id": "post-354941a6-6e71-461a-8303-d4f19727188a",
    "title": "第一张 Iceberg 表如何支持历史查询",
    "desc": "用 Spark 写入、Trino 读取，对比快照、表元数据与底层文件，复现一次时间旅行查询。",
    "topic": "data",
    "tags": [
      "Iceberg",
      "Trino",
      "Spark",
      "大数据开发技术栈",
      "D21"
    ],
    "markdown": "## 一次提交发布的是文件集合\n在支持 Iceberg 的 Spark catalog 中写入订单 A 和 B，记录表的第一份 snapshot_id，再追加 C。新快照可以复用旧数据文件。读者通过目录服务定位当前表元数据，再依次解析快照、manifest list 和 manifest，最后才读取选中的数据文件。\n## 给两个引擎同一个观察点\n在 Trino 的 Iceberg connector 中读取 snapshots 元数据表，选出追加之前的 ID，对业务表执行 FOR VERSION AS OF 加上该 ID。旧快照应只返回 A、B，当前读应有三行。两端必须指向同一 catalog 和同一张表，且旧快照尚在保留期内。跨引擎对账时显式记录快照 ID，可避免把并发提交当作结果差异。\n\n[Apache Iceberg](https://iceberg.apache.org/docs/latest/)\n",
    "revision": "9c77bdd5b3b7a4005bffba955ac43f556e38de02b0d60a56ed5a870b8bfef1a1",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一次提交发布的是文件集合",
        "html": "<p>在支持 Iceberg 的 Spark catalog 中写入订单 A 和 B，记录表的第一份 snapshot_id，再追加 C。新快照可以复用旧数据文件。读者通过目录服务定位当前表元数据，再依次解析快照、manifest list 和 manifest，最后才读取选中的数据文件。</p>\n"
      },
      {
        "title": "给两个引擎同一个观察点",
        "html": "<p>在 Trino 的 Iceberg connector 中读取 snapshots 元数据表，选出追加之前的 ID，对业务表执行 FOR VERSION AS OF 加上该 ID。旧快照应只返回 A、B，当前读应有三行。两端必须指向同一 catalog 和同一张表，且旧快照尚在保留期内。跨引擎对账时显式记录快照 ID，可避免把并发提交当作结果差异。</p>\n<p><a href=\"https://iceberg.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Iceberg</a></p>\n"
      }
    ],
    "related": [
      "post-25befba0-e3a5-4067-b717-38a5544bea55"
    ]
  },
  {
    "id": "post-25befba0-e3a5-4067-b717-38a5544bea55",
    "title": "更新、删除和压实：Iceberg、Hudi、Delta Lake 怎么选",
    "desc": "在固定更新比例下对比写入方式、读取开销、并发约束与引擎兼容性，产出选型表。",
    "topic": "data",
    "tags": [
      "Iceberg",
      "Hudi",
      "Delta",
      "大数据开发技术栈",
      "D22"
    ],
    "markdown": "## 先给更新负载定形\n每日追加一亿行和反复修订一万笔订单，对写入路径的要求不同。Copy-on-write 会重写受影响文件；读时合并类方案将部分成本推迟至查询或压实。真正需要比较的是当前版本和引擎组合支持的写入、删除及读取模式。\n## 用一笔重复更新做筛选\n对每个候选表执行同样的插入、局部更新、删除与重放，再让实际消费引擎查最终状态。记录写入放大、压实前后读取量、快照保存与回滚代价。Hudi 核对记录键与合并规则，Iceberg 核对 delete file 读取支持，Delta 核对 reader/writer 协议与启用的表特性。某个线上引擎无法正确读更新结果，该组合就应先退出性能比较。\n\n[Apache Iceberg](https://iceberg.apache.org/docs/latest/) · [Apache Hudi](https://hudi.apache.org/docs/overview/) · [Delta Lake](https://docs.delta.io/)\n",
    "revision": "11d731d80c186882e9e056c66014ee240856553671e02638f20bd47b33f763db",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "先给更新负载定形",
        "html": "<p>每日追加一亿行和反复修订一万笔订单，对写入路径的要求不同。Copy-on-write 会重写受影响文件；读时合并类方案将部分成本推迟至查询或压实。真正需要比较的是当前版本和引擎组合支持的写入、删除及读取模式。</p>\n"
      },
      {
        "title": "用一笔重复更新做筛选",
        "html": "<p>对每个候选表执行同样的插入、局部更新、删除与重放，再让实际消费引擎查最终状态。记录写入放大、压实前后读取量、快照保存与回滚代价。Hudi 核对记录键与合并规则，Iceberg 核对 delete file 读取支持，Delta 核对 reader/writer 协议与启用的表特性。某个线上引擎无法正确读更新结果，该组合就应先退出性能比较。</p>\n<p><a href=\"https://iceberg.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Iceberg</a> · <a href=\"https://hudi.apache.org/docs/overview/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Hudi</a> · <a href=\"https://docs.delta.io/\" target=\"_blank\" rel=\"noopener noreferrer\">Delta Lake</a></p>\n"
      }
    ],
    "related": [
      "post-3d7d936d-4f64-4249-9fc8-00400713da30"
    ]
  },
  {
    "id": "post-3d7d936d-4f64-4249-9fc8-00400713da30",
    "title": "Iceberg 分区演进与快照维护",
    "desc": "调整分区策略，查询新旧布局，了解文件重写、快照过期和保留窗口。",
    "topic": "data",
    "tags": [
      "Iceberg",
      "分区演进",
      "大数据开发技术栈",
      "D23"
    ],
    "markdown": "## 改布局后旧数据仍在原处\n订单表原先按天写入，后来改为按小时。Iceberg 为分区规则分配 spec ID，旧文件继续按旧规则解释，新文件携带新规则。跨切换点查一个小时，计划器可以对新文件做小时级裁剪，旧日文件则可能仍需读取后过滤。\n## 分清维护动作\nrewrite_data_files 改写数据布局；expire_snapshots 调整可访问历史；清理孤立文件处理无有效表元数据引用的文件。先在元数据表按 spec ID 统计文件数和大小，再决定改写范围。回收策略要覆盖长查询、读者固定快照和写入任务可能的最长运行时间。只改变分区定义不会自动降低旧数据的读取开销。\n\n[Apache Iceberg](https://iceberg.apache.org/docs/latest/)\n",
    "revision": "291c36c59db365ee5ef94ef987a8e850215bc1dff171e4f57771d6a3f22d52dc",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "改布局后旧数据仍在原处",
        "html": "<p>订单表原先按天写入，后来改为按小时。Iceberg 为分区规则分配 spec ID，旧文件继续按旧规则解释，新文件携带新规则。跨切换点查一个小时，计划器可以对新文件做小时级裁剪，旧日文件则可能仍需读取后过滤。</p>\n"
      },
      {
        "title": "分清维护动作",
        "html": "<p>rewrite_data_files 改写数据布局；expire_snapshots 调整可访问历史；清理孤立文件处理无有效表元数据引用的文件。先在元数据表按 spec ID 统计文件数和大小，再决定改写范围。回收策略要覆盖长查询、读者固定快照和写入任务可能的最长运行时间。只改变分区定义不会自动降低旧数据的读取开销。</p>\n<p><a href=\"https://iceberg.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Iceberg</a></p>\n"
      }
    ],
    "related": [
      "post-201eafe1-3d4a-472f-84c9-3beb037f7cd5",
      "post-0dc5f654-5be7-4d88-a60f-78c5b7c0cdaf"
    ]
  },
  {
    "id": "post-0dc5f654-5be7-4d88-a60f-78c5b7c0cdaf",
    "title": "Trino 跨源 Join 为什么可能拖慢业务库",
    "desc": "连接 PostgreSQL 与湖表，检查谓词下推、网络交换和来源侧扫描行数。",
    "topic": "data",
    "tags": [
      "Trino",
      "联邦查询",
      "大数据开发技术栈",
      "D24"
    ],
    "markdown": "## 扫描发生在哪里\nTrino 把湖中的订单与 PostgreSQL 的商户表关联。若来源支持并接受谓词下推，可以只传输少数商户。过滤条件含来源不支持的函数时，可能把整列传到工作节点再过滤，同一个 SQL 的成本因此落在完全不同的系统上。\n## 在查询两端同时取证\n先限制日期和商户范围，查看 EXPLAIN 中 TableScan 与本地 Filter，再在受控数据上执行 EXPLAIN ANALYZE。对比远端返回行数、网络输入与业务库读 I/O。维表小而稳定时可以按明确的新鲜度要求复制到湖中；要求读最新状态时，先给联邦查询配置来源侧资源上限，并审视峰值并发。\n\n[Trino](https://trino.io/docs/current/)\n",
    "revision": "27e19efe9fcb196ac9ffe93da9bddec192076afedfdae6cdefec248750fd4c29",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "扫描发生在哪里",
        "html": "<p>Trino 把湖中的订单与 PostgreSQL 的商户表关联。若来源支持并接受谓词下推，可以只传输少数商户。过滤条件含来源不支持的函数时，可能把整列传到工作节点再过滤，同一个 SQL 的成本因此落在完全不同的系统上。</p>\n"
      },
      {
        "title": "在查询两端同时取证",
        "html": "<p>先限制日期和商户范围，查看 EXPLAIN 中 TableScan 与本地 Filter，再在受控数据上执行 EXPLAIN ANALYZE。对比远端返回行数、网络输入与业务库读 I/O。维表小而稳定时可以按明确的新鲜度要求复制到湖中；要求读最新状态时，先给联邦查询配置来源侧资源上限，并审视峰值并发。</p>\n<p><a href=\"https://trino.io/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">Trino</a></p>\n"
      }
    ],
    "related": [
      "post-5cabe736-f138-458b-b5db-ee670eb3e5cc"
    ]
  },
  {
    "id": "post-5cabe736-f138-458b-b5db-ee670eb3e5cc",
    "title": "ClickHouse 明细表的排序键怎么定",
    "desc": "设计 MergeTree 表，对比商家和时间两种访问路径，检查读取行数与压缩效果。",
    "topic": "data",
    "tags": [
      "ClickHouse",
      "MergeTree",
      "大数据开发技术栈",
      "D25"
    ],
    "markdown": "## 稀疏索引能跳过哪些数据块\n明细表按 (merchant_id, paid_at) 排序，同一商户的时间范围通常落在相邻 granule。只按时间查全部商户，排序键首列缺少约束，可能要检查很多粒度块。ORDER BY 决定物理排序，并不自动保证业务主键唯一。\n## 两张同数据表做验收\n分别用上述排序和 (paid_at, merchant_id) 导入同一批数据。对单商户单日、全商户一小时两组查询查看 EXPLAIN indexes = 1，并从 query_log 读 read_rows 与 read_bytes。保持分区、压缩和合并状态相近。若两个方向都是高频查询，投影或聚合表可以换取另一种访问路径，代价是额外写入和存储。\n\n[ClickHouse](https://clickhouse.com/docs)\n",
    "revision": "5e4cf6c65c4fe73f7f4c702ccf62533d041a8fabb6c490a1be82b98aebd79a01",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "稀疏索引能跳过哪些数据块",
        "html": "<p>明细表按 (merchant_id, paid_at) 排序，同一商户的时间范围通常落在相邻 granule。只按时间查全部商户，排序键首列缺少约束，可能要检查很多粒度块。ORDER BY 决定物理排序，并不自动保证业务主键唯一。</p>\n"
      },
      {
        "title": "两张同数据表做验收",
        "html": "<p>分别用上述排序和 (paid_at, merchant_id) 导入同一批数据。对单商户单日、全商户一小时两组查询查看 EXPLAIN indexes = 1，并从 query_log 读 read_rows 与 read_bytes。保持分区、压缩和合并状态相近。若两个方向都是高频查询，投影或聚合表可以换取另一种访问路径，代价是额外写入和存储。</p>\n<p><a href=\"https://clickhouse.com/docs\" target=\"_blank\" rel=\"noopener noreferrer\">ClickHouse</a></p>\n"
      }
    ],
    "related": [
      "post-cfa90666-c65b-4acc-9c55-5dc8751d41dc"
    ]
  },
  {
    "id": "post-cfa90666-c65b-4acc-9c55-5dc8751d41dc",
    "title": "Doris 与 StarRocks 怎样维护实时订单看板",
    "desc": "分别验证更新键模型、导入和物化视图，用更新延迟、查询耗时与运维要求选型。",
    "topic": "data",
    "tags": [
      "Doris",
      "StarRocks",
      "大数据开发技术栈",
      "D26"
    ],
    "markdown": "## 看板要的是订单最新状态\n一笔订单先付款后退款，明细层保留两个事件，快照看板只应显示最终状态。在 Doris 可以考察 Unique Key 模型，在 StarRocks 考察 Primary Key 表。写入的业务键必须稳定，同时要确认选定导入方式如何处理旧版本晚到。\n## 用乱序输入挑选模型\n向两个测试表依次送入订单 A 的 v1、v3、v2，再删掉 B，核对明细和物化视图。仅凭同键覆盖可能让最后送达的 v2 盖过 v3，应在输入合并或目标加载规则中显式比较业务版本。记录从消息到明细可见、从明细到看板更新两段延迟，分别核验，才能定位看板过时发生在哪一步。\n\n[Apache Doris](https://doris.apache.org/docs/) · [StarRocks](https://docs.starrocks.io/)\n",
    "revision": "44417e4ddf8a5f321fb084a343a7b96ee314702ee0b328e70ad4b62902d58e78",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "看板要的是订单最新状态",
        "html": "<p>一笔订单先付款后退款，明细层保留两个事件，快照看板只应显示最终状态。在 Doris 可以考察 Unique Key 模型，在 StarRocks 考察 Primary Key 表。写入的业务键必须稳定，同时要确认选定导入方式如何处理旧版本晚到。</p>\n"
      },
      {
        "title": "用乱序输入挑选模型",
        "html": "<p>向两个测试表依次送入订单 A 的 v1、v3、v2，再删掉 B，核对明细和物化视图。仅凭同键覆盖可能让最后送达的 v2 盖过 v3，应在输入合并或目标加载规则中显式比较业务版本。记录从消息到明细可见、从明细到看板更新两段延迟，分别核验，才能定位看板过时发生在哪一步。</p>\n<p><a href=\"https://doris.apache.org/docs/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Doris</a> · <a href=\"https://docs.starrocks.io/\" target=\"_blank\" rel=\"noopener noreferrer\">StarRocks</a></p>\n"
      }
    ],
    "related": [
      "post-4a2e4d20-4124-4723-8195-df9deaa9da52"
    ]
  },
  {
    "id": "post-4a2e4d20-4124-4723-8195-df9deaa9da52",
    "title": "HBase 的 RowKey 与热点，如何在设计时发现",
    "desc": "为订单点查和时间范围查询设计两种键，推导 Region 分布并说明加盐的读取代价。",
    "topic": "data",
    "tags": [
      "HBase",
      "RowKey",
      "大数据开发技术栈",
      "D27"
    ],
    "markdown": "## 把两类查询写成键范围\nRegion 按 RowKey 的字节序切分。顺序增长的时间前缀会让新写入集中到尾部 Region。用商家号加定长时间和订单 ID，某商家的时间范围可以变成连续扫描；若少数商家极热，仍会集中写入。\n## 加盐之后怎么算读放大\n假设按订单 ID 的哈希取四个桶，键形如 bucket|merchant|time|order。按订单定位且知道全部键成分时可以计算桶；按商户查一小时需要四段范围扫描，再归并排序。实验中比较每个 Region 的写入量、并行扫描数与尾延迟，并提前按桶预分区。若主要按订单号查询却不知道商家和时间，还需独立索引或另一张访问表。\n\n[Apache HBase](https://hbase.apache.org/book.html)\n",
    "revision": "78f3dfb6d7605474d2611799504fc7ac796017c8d9e69be3573c5bdde2314679",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "把两类查询写成键范围",
        "html": "<p>Region 按 RowKey 的字节序切分。顺序增长的时间前缀会让新写入集中到尾部 Region。用商家号加定长时间和订单 ID，某商家的时间范围可以变成连续扫描；若少数商家极热，仍会集中写入。</p>\n"
      },
      {
        "title": "加盐之后怎么算读放大",
        "html": "<p>假设按订单 ID 的哈希取四个桶，键形如 bucket|merchant|time|order。按订单定位且知道全部键成分时可以计算桶；按商户查一小时需要四段范围扫描，再归并排序。实验中比较每个 Region 的写入量、并行扫描数与尾延迟，并提前按桶预分区。若主要按订单号查询却不知道商家和时间，还需独立索引或另一张访问表。</p>\n<p><a href=\"https://hbase.apache.org/book.html\" target=\"_blank\" rel=\"noopener noreferrer\">Apache HBase</a></p>\n"
      }
    ],
    "related": [
      "post-afd5764a-2019-4550-9d06-c73cdf080312"
    ]
  },
  {
    "id": "post-afd5764a-2019-4550-9d06-c73cdf080312",
    "title": "Airflow 如何安全补算三天数据",
    "desc": "编写按数据区间运行的 DAG，实验重试与 Backfill，附 DolphinScheduler 的任务依赖映射。",
    "topic": "data",
    "tags": [
      "Airflow",
      "Backfill",
      "大数据开发技术栈",
      "D28"
    ],
    "markdown": "## 补算必须能表达同一段输入\n任务在 5 日执行，补的是 2 日的数据区间。SQL 用 data_interval_start 和 data_interval_end 过滤，开始闭、结束开。用系统当前日期拼路径会让三个补算任务都覆盖今天。把输出键设为业务日与商户，先写临时结果，通过事务或表快照整体发布。\n## 安排依赖与并发\n让 2 日任务在写临时结果后失败，再从调度器重试。验收每个日期的主键、金额和上游输入版本。跨日滚动七天指标时，2 日明细的变动还影响后面六个日期。DolphinScheduler 中也要显式表达业务日期参数、上下游与并发限制；调度依赖成功只能证明任务结束，发布前仍应查看数据质量条件。\n\n## 在调度外验证半开区间\n```sql\nWITH events(t,cents) AS (VALUES\n  ('2026-12-02 00:00:00',100), ('2026-12-02 23:59:59',200),\n  ('2026-12-03 00:00:00',300))\nSELECT SUM(cents) FROM events\nWHERE t >= '2026-12-02 00:00:00' AND t < '2026-12-03 00:00:00';\n```\n固定格式时间的这个样本应返回 300。把结束条件改成小于等于，会把下一天的第一条也算进来。生产模型使用有明确定义时区的时间类型和调度参数。\n\n[Apache Airflow](https://airflow.apache.org/docs/apache-airflow/stable/)\n",
    "revision": "8aaf6797e1d54fe8f274608d3b55d47aff59bb1ad4469d5dac49db23c37ebe29",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "补算必须能表达同一段输入",
        "html": "<p>任务在 5 日执行，补的是 2 日的数据区间。SQL 用 data_interval_start 和 data_interval_end 过滤，开始闭、结束开。用系统当前日期拼路径会让三个补算任务都覆盖今天。把输出键设为业务日与商户，先写临时结果，通过事务或表快照整体发布。</p>\n"
      },
      {
        "title": "安排依赖与并发",
        "html": "<p>让 2 日任务在写临时结果后失败，再从调度器重试。验收每个日期的主键、金额和上游输入版本。跨日滚动七天指标时，2 日明细的变动还影响后面六个日期。DolphinScheduler 中也要显式表达业务日期参数、上下游与并发限制；调度依赖成功只能证明任务结束，发布前仍应查看数据质量条件。</p>\n"
      },
      {
        "title": "在调度外验证半开区间",
        "html": "<div class=\"code-block\"><div class=\"code-top\">sql</div><pre><code>WITH events(t,cents) AS (VALUES\n  (&#39;2026-12-02 00:00:00&#39;,100), (&#39;2026-12-02 23:59:59&#39;,200),\n  (&#39;2026-12-03 00:00:00&#39;,300))\nSELECT SUM(cents) FROM events\nWHERE t &gt;= &#39;2026-12-02 00:00:00&#39; AND t &lt; &#39;2026-12-03 00:00:00&#39;;</code></pre></div><p>固定格式时间的这个样本应返回 300。把结束条件改成小于等于，会把下一天的第一条也算进来。生产模型使用有明确定义时区的时间类型和调度参数。</p>\n<p><a href=\"https://airflow.apache.org/docs/apache-airflow/stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Airflow</a></p>\n"
      }
    ],
    "related": [
      "post-f17a2316-44a4-47dd-b2db-fbe30dde2826"
    ]
  },
  {
    "id": "post-f17a2316-44a4-47dd-b2db-fbe30dde2826",
    "title": "上游少送了一批订单，怎样在出报表前发现",
    "desc": "用 dbt tests 和 SQL 检查唯一性、完整性、新鲜度与金额平衡，区分阻断与告警。",
    "topic": "data",
    "tags": [
      "dbt",
      "数据质量",
      "大数据开发技术栈",
      "D29"
    ],
    "markdown": "## 唯一且非空的数据也可能缺了一批\n若某渠道整批漏传，余下订单的主键照样唯一，金额照样非空。为每个预期渠道和业务日建立到货清单，把清单左关联实际批次，能把“零行”和“未收到”分别标记。跨系统对账以相同截止位置为前提。\n## 给检查结果分配动作\n构造四份样本，分别破坏主键唯一性、业务金额平衡、渠道完整性和新鲜度。dbt 的 singular test 可以直接返回违反约束的明细行。主键冲突停止发布，迟到批次先标暂估并记录重算期限；对营销波动造成的总量异常先留出调查通道。保存触发样本，避免告警只剩一行失败计数。\n\n[dbt](https://docs.getdbt.com/docs)\n",
    "revision": "5e0f560a69d5cf357e57fad03e901a4c1928c0f727d61f6053f2f039722312d6",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "唯一且非空的数据也可能缺了一批",
        "html": "<p>若某渠道整批漏传，余下订单的主键照样唯一，金额照样非空。为每个预期渠道和业务日建立到货清单，把清单左关联实际批次，能把“零行”和“未收到”分别标记。跨系统对账以相同截止位置为前提。</p>\n"
      },
      {
        "title": "给检查结果分配动作",
        "html": "<p>构造四份样本，分别破坏主键唯一性、业务金额平衡、渠道完整性和新鲜度。dbt 的 singular test 可以直接返回违反约束的明细行。主键冲突停止发布，迟到批次先标暂估并记录重算期限；对营销波动造成的总量异常先留出调查通道。保存触发样本，避免告警只剩一行失败计数。</p>\n<p><a href=\"https://docs.getdbt.com/docs\" target=\"_blank\" rel=\"noopener noreferrer\">dbt</a></p>\n"
      }
    ],
    "related": [
      "post-fe234bc5-cc6f-45fa-9b12-f303f0b8ade7"
    ]
  },
  {
    "id": "post-fe234bc5-cc6f-45fa-9b12-f303f0b8ade7",
    "title": "一个指标能追溯到哪张源表",
    "desc": "用 OpenLineage 采集一次作业事件，在 DataHub 展示血缘、负责人及字段变更影响。",
    "topic": "data",
    "tags": [
      "OpenLineage",
      "DataHub",
      "大数据开发技术栈",
      "D30"
    ],
    "markdown": "## 让一次运行留下输入和输出\n为“每日净额”作业确定稳定的 job 名、每次执行唯一的 runId，以及可跨集群识别的 dataset namespace 和 name。发送 START 和 COMPLETE 事件，并在运行信息中关联 SQL 版本、输入分区与输出表。相同表名落在测试和生产两套环境时不能共用身份。\n## 验证影响面\n将 OpenLineage 事件接入配置好的 DataHub 摄取链路，从看板反查到汇总表、流水表及负责人。给源字段添加新名，在测试环境运行，核对告警涉及哪些下游。表级血缘只能确定潜在影响，字段级变换还要结合解析结果和人工补充。动态 SQL、UDF 和外部文件常是检查血缘覆盖率的好样本。\n\n[OpenLineage](https://openlineage.io/docs/)\n",
    "revision": "b318bd9e455f545cb27cd92a5cb8fb9db304a8bf8150c6f096b8300c8bd99932",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "让一次运行留下输入和输出",
        "html": "<p>为“每日净额”作业确定稳定的 job 名、每次执行唯一的 runId，以及可跨集群识别的 dataset namespace 和 name。发送 START 和 COMPLETE 事件，并在运行信息中关联 SQL 版本、输入分区与输出表。相同表名落在测试和生产两套环境时不能共用身份。</p>\n"
      },
      {
        "title": "验证影响面",
        "html": "<p>将 OpenLineage 事件接入配置好的 DataHub 摄取链路，从看板反查到汇总表、流水表及负责人。给源字段添加新名，在测试环境运行，核对告警涉及哪些下游。表级血缘只能确定潜在影响，字段级变换还要结合解析结果和人工补充。动态 SQL、UDF 和外部文件常是检查血缘覆盖率的好样本。</p>\n<p><a href=\"https://openlineage.io/docs/\" target=\"_blank\" rel=\"noopener noreferrer\">OpenLineage</a></p>\n"
      }
    ],
    "related": [
      "post-9a452b4a-0b90-4f78-acce-1c1646910eee"
    ]
  },
  {
    "id": "post-9a452b4a-0b90-4f78-acce-1c1646910eee",
    "title": "分析师能看成交额，能看到手机号吗",
    "desc": "在 Trino 设计角色、列掩码和行过滤，用两个账号验收查询结果与审计记录。",
    "topic": "data",
    "tags": [
      "Trino",
      "数据权限",
      "大数据开发技术栈",
      "D31"
    ],
    "markdown": "## 从查询意图推导授权\n分析师要比较各渠道成交额，财务需要核对具体流水，客服只看负责商户。按角色配置表访问、列掩码和行过滤，使任一查询路径都在服务端执行策略。共享报表账户会把不同人的授权合并，审计时应保留真实调用身份。\n## 用两个租户核对结果\n在隔离环境放入甲乙各一条订单，用两个受限身份分别查询明细、聚合与视图。核对行数、手机号展示和审计记录，再检查底层存储是否也有相应授权。缓存跨角色共享可能让授权后的结果被另一角色读到，缓存键应包含权限上下文与策略版本，并有失效路径。\n\n[Trino](https://trino.io/docs/current/)\n",
    "revision": "7024eaa6ba5c5a8c4a52dc1a8f85bebdafbc68344c37f96b026412ae25feb346",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "从查询意图推导授权",
        "html": "<p>分析师要比较各渠道成交额，财务需要核对具体流水，客服只看负责商户。按角色配置表访问、列掩码和行过滤，使任一查询路径都在服务端执行策略。共享报表账户会把不同人的授权合并，审计时应保留真实调用身份。</p>\n"
      },
      {
        "title": "用两个租户核对结果",
        "html": "<p>在隔离环境放入甲乙各一条订单，用两个受限身份分别查询明细、聚合与视图。核对行数、手机号展示和审计记录，再检查底层存储是否也有相应授权。缓存跨角色共享可能让授权后的结果被另一角色读到，缓存键应包含权限上下文与策略版本，并有失效路径。</p>\n<p><a href=\"https://trino.io/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">Trino</a></p>\n"
      }
    ],
    "related": [
      "post-a89d2b52-56ec-4f94-8e08-ad1e3402a380"
    ]
  },
  {
    "id": "post-a89d2b52-56ec-4f94-8e08-ad1e3402a380",
    "title": "从 Kafka lag 找到报表延迟的真正原因",
    "desc": "用 Prometheus 与 Grafana 联查积压、Flink 反压和业务新鲜度，重建一次故障时间线。",
    "topic": "data",
    "tags": [
      "Kafka",
      "Flink",
      "Prometheus",
      "大数据开发技术栈",
      "D32"
    ],
    "markdown": "## 三只时钟指向不同的问题\nKafka lag 记录位置差，事件新鲜度看源事件时间到当前时刻的差，看板新鲜度来自最后一次成功提交。上游完全停发时，消费端可以 lag 为零，报表却越来越旧。低流量时可用预期批次或心跳区分业务安静与采集停顿。\n## 逆着数据流找第一个异常\n对齐 Grafana 图上的时间轴，同时查看每分区输入速率、Flink 反压及 Sink 提交耗时。若先出现 Sink 延迟，再出现上游反压和 Kafka 积压，增加消费者通常只会扩大待写并发。降低测试 Sink 吞吐再恢复，核查积压清空时间和最新业务可见时间是否一起恢复。\n\n[Prometheus](https://prometheus.io/docs/introduction/overview/)\n",
    "revision": "ec428424b5aa5132e458a7a68f9c630a0d8f41efb81276caf44f775b7319df7d",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "三只时钟指向不同的问题",
        "html": "<p>Kafka lag 记录位置差，事件新鲜度看源事件时间到当前时刻的差，看板新鲜度来自最后一次成功提交。上游完全停发时，消费端可以 lag 为零，报表却越来越旧。低流量时可用预期批次或心跳区分业务安静与采集停顿。</p>\n"
      },
      {
        "title": "逆着数据流找第一个异常",
        "html": "<p>对齐 Grafana 图上的时间轴，同时查看每分区输入速率、Flink 反压及 Sink 提交耗时。若先出现 Sink 延迟，再出现上游反压和 Kafka 积压，增加消费者通常只会扩大待写并发。降低测试 Sink 吞吐再恢复，核查积压清空时间和最新业务可见时间是否一起恢复。</p>\n<p><a href=\"https://prometheus.io/docs/introduction/overview/\" target=\"_blank\" rel=\"noopener noreferrer\">Prometheus</a></p>\n"
      }
    ],
    "related": [
      "post-38e36df8-97db-4159-b263-aabcc484ba65"
    ]
  },
  {
    "id": "post-38e36df8-97db-4159-b263-aabcc484ba65",
    "title": "如何给一张报表算资源账",
    "desc": "对照 YARN 与 Kubernetes 的资源配置，在统一数据量下记录执行时间、CPU 时间、扫描量和存储占用。",
    "topic": "data",
    "tags": [
      "YARN",
      "Kubernetes",
      "成本",
      "大数据开发技术栈",
      "D33"
    ],
    "markdown": "## 一次执行的资源账如何拆分\n测试作业申请 8 核持续半小时，占用 4 核时的调度额度。实际 CPU 使用若随等待 I/O 下降，资源账单和使用效率就会不同。内存同样按容量乘时长记账，还需要加入对象存储请求、网络传输与失败重试。\n## 让对照有相同前提\n在 YARN 与 Kubernetes 上记录相同输入快照、执行计划、并行度与运行时版本，标明冷启动、队列等待和执行时间。若平台按节点付费，作业成本还需要明确空闲容量分摊。验收以“在 SLA 内完成且对账通过的一次日报”为单位，避免只统计成功尝试的计算时间。\n\n[Kubernetes](https://kubernetes.io/docs/concepts/)\n",
    "revision": "218c8d3401e69dcbeebfdbc22f82f0e7c934736106689c1119011e7b4fe9e0d6",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一次执行的资源账如何拆分",
        "html": "<p>测试作业申请 8 核持续半小时，占用 4 核时的调度额度。实际 CPU 使用若随等待 I/O 下降，资源账单和使用效率就会不同。内存同样按容量乘时长记账，还需要加入对象存储请求、网络传输与失败重试。</p>\n"
      },
      {
        "title": "让对照有相同前提",
        "html": "<p>在 YARN 与 Kubernetes 上记录相同输入快照、执行计划、并行度与运行时版本，标明冷启动、队列等待和执行时间。若平台按节点付费，作业成本还需要明确空闲容量分摊。验收以“在 SLA 内完成且对账通过的一次日报”为单位，避免只统计成功尝试的计算时间。</p>\n<p><a href=\"https://kubernetes.io/docs/concepts/\" target=\"_blank\" rel=\"noopener noreferrer\">Kubernetes</a></p>\n"
      }
    ],
    "related": [
      "post-f0200805-f800-468d-8377-b89bf85ecfbf"
    ]
  },
  {
    "id": "post-f0200805-f800-468d-8377-b89bf85ecfbf",
    "title": "从本地实验到可回滚的数据作业",
    "desc": "用 Docker、CI 与版本化 SQL 验证兼容性，做一次失败发布后的代码回滚与数据修复。",
    "topic": "data",
    "tags": [
      "Docker",
      "CI",
      "数据发布",
      "大数据开发技术栈",
      "D34"
    ],
    "markdown": "## 回滚代码后，昨天写入的表还在\nSQL 新版本把退款符号写反，部署旧镜像只影响下一次计算。已发布分区仍含错误值。给每次产出记录镜像摘要、SQL 版本、源快照和目标快照，可以精确定位哪几个业务日需要修复。\n## 走一次影子发布\n用容器固定依赖，CI 在跨日退款、重复消息和空分区样本上验证结果。新代码先写影子表，比较逐键金额与总数，校验后切换视图或提交快照。若发布后出现问题，先恢复读者所用版本，再用固定输入补算受影响分区，并将修复传播到派生看板。输入历史保留期决定能否重现旧结果。\n\n[Docker](https://docs.docker.com/)\n",
    "revision": "00b76da407cd6a7ca6c8a9c80332b5e4bd4351006d1c2d483955795aa41d2d0e",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "回滚代码后，昨天写入的表还在",
        "html": "<p>SQL 新版本把退款符号写反，部署旧镜像只影响下一次计算。已发布分区仍含错误值。给每次产出记录镜像摘要、SQL 版本、源快照和目标快照，可以精确定位哪几个业务日需要修复。</p>\n"
      },
      {
        "title": "走一次影子发布",
        "html": "<p>用容器固定依赖，CI 在跨日退款、重复消息和空分区样本上验证结果。新代码先写影子表，比较逐键金额与总数，校验后切换视图或提交快照。若发布后出现问题，先恢复读者所用版本，再用固定输入补算受影响分区，并将修复传播到派生看板。输入历史保留期决定能否重现旧结果。</p>\n<p><a href=\"https://docs.docker.com/\" target=\"_blank\" rel=\"noopener noreferrer\">Docker</a></p>\n"
      }
    ],
    "related": [
      "post-50d1cb0c-daf8-4e1b-add1-a2085859b56d"
    ]
  },
  {
    "id": "post-50d1cb0c-daf8-4e1b-add1-a2085859b56d",
    "title": "毕业实战一：交付一套可对账的离线数仓",
    "desc": "接通 MySQL、对象存储、Spark、Iceberg、dbt 与调度。输入包含跨日退款和重复支付，产出日结表及差异明细。",
    "topic": "data",
    "tags": [
      "Spark",
      "Iceberg",
      "dbt",
      "大数据开发技术栈",
      "D35"
    ],
    "markdown": "## 用三个金额验收离线链路\n准备一笔 100 元付款、一条同流水号的重发、一笔次日完成的 30 元退款。MySQL 抽取保留业务键、版本和操作类型，原始批次写入对象存储，Spark 合并后落到 Iceberg 明细。按资金发生日聚合，两天依次为 100 和 −30；按原订单日归属并观察到次日，应为 70。\n## 日结包里要带上哪些证据\n在 dbt 中建立唯一性、输入完整性与金额约束，发布时记录源端终止位置、表快照和时区。调度器重跑同一输入后，目标行数和逐键金额应完全相同。刻意漏掉退款文件再跑，对账表应给出缺失的退款号。能从一个差额回到原始流水，才具备把日结交给财务复核的条件。\n\n[Apache Iceberg](https://iceberg.apache.org/docs/latest/)\n",
    "revision": "9f2ad14669fac3a81d18b7cb24a3a3e5e7ec80e295b5ef096a5a5088348fdbf7",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "用三个金额验收离线链路",
        "html": "<p>准备一笔 100 元付款、一条同流水号的重发、一笔次日完成的 30 元退款。MySQL 抽取保留业务键、版本和操作类型，原始批次写入对象存储，Spark 合并后落到 Iceberg 明细。按资金发生日聚合，两天依次为 100 和 −30；按原订单日归属并观察到次日，应为 70。</p>\n"
      },
      {
        "title": "日结包里要带上哪些证据",
        "html": "<p>在 dbt 中建立唯一性、输入完整性与金额约束，发布时记录源端终止位置、表快照和时区。调度器重跑同一输入后，目标行数和逐键金额应完全相同。刻意漏掉退款文件再跑，对账表应给出缺失的退款号。能从一个差额回到原始流水，才具备把日结交给财务复核的条件。</p>\n<p><a href=\"https://iceberg.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Iceberg</a></p>\n"
      }
    ],
    "related": [
      "post-5ad89301-51c7-499d-8286-36e60241cf52"
    ]
  },
  {
    "id": "post-5ad89301-51c7-499d-8286-36e60241cf52",
    "title": "毕业实战二 · 让实时成交额与离线日结对齐",
    "desc": "接通 Kafka、Flink 和 OLAP 看板，用同一批事件生成实时暂估表和离线日结表，核对跨日退款。",
    "topic": "data",
    "tags": [
      "Kafka",
      "Flink",
      "流批对账",
      "大数据开发技术栈",
      "D36"
    ],
    "markdown": "## 实时与离线共用同一业务键\nKafka 提供有序的分区输入，Flink 维护商户日净额，OLAP 表保存可查询结果。离线日结从同一批原始流水独立重算。两条路径应共享币种、业务日、退款归属与键定义，同时各自保留独立的实现和对账能力。\n## 用截止位置解释暂估\n设窗口关闭时已读到退款 R1，日结截止前又到 R2。冻结消费位置，先在相同事件集合上做对账，再扩大到日结截止位置。若第一轮一致，新增差额可以用新增流水逐笔解释；若第一轮就不同，检查重复、符号和窗口边界。看板给出“计算截至何时”及更正版本，读者才能区分未到齐和算错。\n\n[Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/)\n",
    "revision": "ac4ddb14d71180700a786bc51efbe3821dcb4a857b3d90192a1e449d73c8494f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "实时与离线共用同一业务键",
        "html": "<p>Kafka 提供有序的分区输入，Flink 维护商户日净额，OLAP 表保存可查询结果。离线日结从同一批原始流水独立重算。两条路径应共享币种、业务日、退款归属与键定义，同时各自保留独立的实现和对账能力。</p>\n"
      },
      {
        "title": "用截止位置解释暂估",
        "html": "<p>设窗口关闭时已读到退款 R1，日结截止前又到 R2。冻结消费位置，先在相同事件集合上做对账，再扩大到日结截止位置。若第一轮一致，新增差额可以用新增流水逐笔解释；若第一轮就不同，检查重复、符号和窗口边界。看板给出“计算截至何时”及更正版本，读者才能区分未到齐和算错。</p>\n<p><a href=\"https://nightlies.apache.org/flink/flink-docs-stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Flink</a></p>\n"
      }
    ],
    "related": [
      "post-96ac12cd-b49f-4a04-a066-81e52b774ab5",
      "post-50d1cb0c-daf8-4e1b-add1-a2085859b56d"
    ]
  },
  {
    "id": "post-7cc2f4d6-68de-454b-86b4-fc6626ca96d2",
    "title": "从一个 HTTP 请求跑通模型调用",
    "desc": "用 Python、虚拟环境、HTTP 与模型 SDK 读取响应、结束原因和用量，保存可重放的响应样例。",
    "topic": "ai",
    "tags": [
      "Python",
      "HTTP",
      "LLM",
      "Agent 开发工程师技术栈",
      "A01"
    ],
    "markdown": "## 第一条请求需要保留哪些信息\n用独立 Python 环境安装所选服务商的 SDK，通过环境变量提供凭据，选择账户实际可用的模型。先发送一条固定问题“100 减 30 等于多少”，要求只返回整数。把超时设置在 HTTP 层，记录请求 ID、模型版本、结束原因、文本和用量。应用日志只保留脱敏样本。\n## 写下调用方的三种分支\nHTTP 成功且正常结束时解析文本；输出达到上限时标记截断；限流时读取服务端的退避提示并受总时限约束。即便使用兼容接口，不同服务仍可能用不同事件表达结束。保存一份成功、一份截断和一份错误响应到测试夹具，让解析器离线回放。样本答案 70 可以用整数断言，不需要再调用模型评分。\n\n## 在兼容 Chat Completions 的端点发出请求\n在独立环境安装 openai 包，设置 MODEL_BASE_URL、MODEL_API_KEY 和 MODEL_ID 后运行。这段代码要求端点支持 Chat Completions；日志只打印请求标识、结束原因和答案。\n```python\nimport os\nfrom openai import OpenAI\nclient = OpenAI(base_url=os.environ[\"MODEL_BASE_URL\"],\n                api_key=os.environ[\"MODEL_API_KEY\"], timeout=15, max_retries=0)\nresult = client.chat.completions.create(\n    model=os.environ[\"MODEL_ID\"],\n    messages=[{\"role\":\"user\",\"content\":\"只返回整数：100 减 30 等于多少？\"}],\n)\nchoice = result.choices[0]\nprint(result.id, choice.finish_reason, choice.message.content)\n```\n\n[OpenAI Python SDK](https://github.com/openai/openai-python)\n",
    "revision": "e335e6f8445949bbd9a59e3c784395cdfac8764e27abfb2879d6494d9408f5e6",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "第一条请求需要保留哪些信息",
        "html": "<p>用独立 Python 环境安装所选服务商的 SDK，通过环境变量提供凭据，选择账户实际可用的模型。先发送一条固定问题“100 减 30 等于多少”，要求只返回整数。把超时设置在 HTTP 层，记录请求 ID、模型版本、结束原因、文本和用量。应用日志只保留脱敏样本。</p>\n"
      },
      {
        "title": "写下调用方的三种分支",
        "html": "<p>HTTP 成功且正常结束时解析文本；输出达到上限时标记截断；限流时读取服务端的退避提示并受总时限约束。即便使用兼容接口，不同服务仍可能用不同事件表达结束。保存一份成功、一份截断和一份错误响应到测试夹具，让解析器离线回放。样本答案 70 可以用整数断言，不需要再调用模型评分。</p>\n"
      },
      {
        "title": "在兼容 Chat Completions 的端点发出请求",
        "html": "<p>在独立环境安装 openai 包，设置 MODEL_BASE_URL、MODEL_API_KEY 和 MODEL_ID 后运行。这段代码要求端点支持 Chat Completions；日志只打印请求标识、结束原因和答案。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>import os\nfrom openai import OpenAI\nclient = OpenAI(base_url=os.environ[&quot;MODEL_BASE_URL&quot;],\n                api_key=os.environ[&quot;MODEL_API_KEY&quot;], timeout=15, max_retries=0)\nresult = client.chat.completions.create(\n    model=os.environ[&quot;MODEL_ID&quot;],\n    messages=[{&quot;role&quot;:&quot;user&quot;,&quot;content&quot;:&quot;只返回整数：100 减 30 等于多少？&quot;}],\n)\nchoice = result.choices[0]\nprint(result.id, choice.finish_reason, choice.message.content)</code></pre></div><p><a href=\"https://github.com/openai/openai-python\" target=\"_blank\" rel=\"noopener noreferrer\">OpenAI Python SDK</a></p>\n"
      }
    ],
    "related": [
      "post-b7bab194-e2af-4621-832d-1b4a41e117dc"
    ]
  },
  {
    "id": "post-b7bab194-e2af-4621-832d-1b4a41e117dc",
    "title": "上下文窗口里究竟放了什么",
    "desc": "认识 Token、消息角色、采样与输出预算，观察同一任务在材料被截断后如何失去依据。",
    "topic": "ai",
    "tags": [
      "Token",
      "上下文",
      "Agent 开发工程师技术栈",
      "A02"
    ],
    "markdown": "## 给上下文做一张收支表\n假设某接口的共享窗口为 8192 个 token，系统说明与工具定义用掉 1200，历史对话 3400，证据 2600，再预留 1200 给回答，总需求为 8400。需要至少腾出 208 个位置。按字符数估计容易漏算中文、JSON 转义与工具 schema，实际使用对应模型的计数器并对照服务端用量。\n## 截断时先保什么\n在手册中放入两条不同日期的退款规则，让问题明确要求最新生效版。重复运行时只改变历史长度，观察截断是否恰好删去日期。保留原问题、权限约束、证据来源与生效时间，先压缩可重建的闲聊。低温度能减少部分输出波动，仍需保存模型版本与多次运行结果。\n\n[OpenAI Python SDK](https://github.com/openai/openai-python)\n",
    "revision": "c1e76f949d7331827e86bc929c2b052a772915adfea0db0d830573039028652c",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "给上下文做一张收支表",
        "html": "<p>假设某接口的共享窗口为 8192 个 token，系统说明与工具定义用掉 1200，历史对话 3400，证据 2600，再预留 1200 给回答，总需求为 8400。需要至少腾出 208 个位置。按字符数估计容易漏算中文、JSON 转义与工具 schema，实际使用对应模型的计数器并对照服务端用量。</p>\n"
      },
      {
        "title": "截断时先保什么",
        "html": "<p>在手册中放入两条不同日期的退款规则，让问题明确要求最新生效版。重复运行时只改变历史长度，观察截断是否恰好删去日期。保留原问题、权限约束、证据来源与生效时间，先压缩可重建的闲聊。低温度能减少部分输出波动，仍需保存模型版本与多次运行结果。</p>\n<p><a href=\"https://github.com/openai/openai-python\" target=\"_blank\" rel=\"noopener noreferrer\">OpenAI Python SDK</a></p>\n"
      }
    ],
    "related": [
      "post-2908bc9e-f5d9-4280-aeb4-f0f7d984b61b"
    ]
  },
  {
    "id": "post-2908bc9e-f5d9-4280-aeb4-f0f7d984b61b",
    "title": "让模型交付能被程序消费的结果",
    "desc": "用 JSON Schema 与 Pydantic 定义指标查询参数，分别处理缺失日期、非法枚举和模型拒答。",
    "topic": "ai",
    "tags": [
      "JSON",
      "Agent 开发工程师技术栈",
      "A03"
    ],
    "markdown": "## 形状正确之后还要验证业务含义\n指标查询至少有指标名、开始日、结束日与时区。结构化输出有助于约束枚举和类型，但一个格式正确的日期范围仍可能倒置，或请求超出用户权限的数据。应用先判断是否拒答或截断，再解析，最后授权并执行。\n```python\nfrom datetime import date\nfrom typing import Literal\nfrom pydantic import BaseModel, ConfigDict\nclass Query(BaseModel):\n    model_config = ConfigDict(extra=\"forbid\")\n    metric: Literal[\"net_paid\", \"refunds\"]\n    start: date\n    end: date\nq = Query.model_validate({\"metric\":\"refunds\",\"start\":\"2026-12-01\",\"end\":\"2026-12-02\"})\nassert q.start < q.end\n```\n## 把失败返回给正确的一方\n以上使用 Pydantic 2。在线处理用显式校验抛出可处理的错误，约定结束日不包含在区间内。缺少日期向用户澄清；非法枚举可在预算内要求模型修正；身份与权限检查失败交给服务端。保留原始结构和校验错误类型供回放。\n\n[Pydantic](https://docs.pydantic.dev/latest/)\n",
    "revision": "d91d44261da2a20195fc330380f71cbbdfb19550e2b8bb7b2809a741be00944a",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "形状正确之后还要验证业务含义",
        "html": "<p>指标查询至少有指标名、开始日、结束日与时区。结构化输出有助于约束枚举和类型，但一个格式正确的日期范围仍可能倒置，或请求超出用户权限的数据。应用先判断是否拒答或截断，再解析，最后授权并执行。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>from datetime import date\nfrom typing import Literal\nfrom pydantic import BaseModel, ConfigDict\nclass Query(BaseModel):\n    model_config = ConfigDict(extra=&quot;forbid&quot;)\n    metric: Literal[&quot;net_paid&quot;, &quot;refunds&quot;]\n    start: date\n    end: date\nq = Query.model_validate({&quot;metric&quot;:&quot;refunds&quot;,&quot;start&quot;:&quot;2026-12-01&quot;,&quot;end&quot;:&quot;2026-12-02&quot;})\nassert q.start &lt; q.end</code></pre></div>"
      },
      {
        "title": "把失败返回给正确的一方",
        "html": "<p>以上使用 Pydantic 2。在线处理用显式校验抛出可处理的错误，约定结束日不包含在区间内。缺少日期向用户澄清；非法枚举可在预算内要求模型修正；身份与权限检查失败交给服务端。保留原始结构和校验错误类型供回放。</p>\n<p><a href=\"https://docs.pydantic.dev/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Pydantic</a></p>\n"
      }
    ],
    "related": [
      "post-41585aa8-0e01-4c5b-b29f-07a87d6f0ea0"
    ]
  },
  {
    "id": "post-41585aa8-0e01-4c5b-b29f-07a87d6f0ea0",
    "title": "用流式响应做一个可取消的问答接口",
    "desc": "用 asyncio、FastAPI 与 SSE 显示首个事件，验证客户端断开后的资源释放。",
    "topic": "ai",
    "tags": [
      "FastAPI",
      "SSE",
      "asyncio",
      "Agent 开发工程师技术栈",
      "A04"
    ],
    "markdown": "## 一个 token 到达之前，连接已经建立\n服务端可用 FastAPI 的 StreamingResponse 返回 text/event-stream。一次业务事件以空行结束，文本放进 JSON 序列化后的 data 字段。客户端按事件边界解码，网络 chunk 可以恰好切在多字节字符或半个 JSON 之间。\n## 取消必须传到实际生产者\n在异步生成器中逐段等待上游输出，并在 finally 中关闭上游流；若使用独立生产者任务，还需显式取消并等待它退出。为缓冲队列设上限，让慢客户端产生背压。用客户端收到第一条事件后主动关闭做验收，分别记录首事件、首段模型文本、最后一次上游读取和资源释放时间。代理缓冲会让本地正常的流在部署后攒成一大块再发。\n\n[FastAPI](https://fastapi.tiangolo.com/)\n",
    "revision": "e0a803442e3665dd8be8d9cd64f8a56568e2d1c2ce6defb182eef5d8cea0028c",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一个 token 到达之前，连接已经建立",
        "html": "<p>服务端可用 FastAPI 的 StreamingResponse 返回 text/event-stream。一次业务事件以空行结束，文本放进 JSON 序列化后的 data 字段。客户端按事件边界解码，网络 chunk 可以恰好切在多字节字符或半个 JSON 之间。</p>\n"
      },
      {
        "title": "取消必须传到实际生产者",
        "html": "<p>在异步生成器中逐段等待上游输出，并在 finally 中关闭上游流；若使用独立生产者任务，还需显式取消并等待它退出。为缓冲队列设上限，让慢客户端产生背压。用客户端收到第一条事件后主动关闭做验收，分别记录首事件、首段模型文本、最后一次上游读取和资源释放时间。代理缓冲会让本地正常的流在部署后攒成一大块再发。</p>\n<p><a href=\"https://fastapi.tiangolo.com/\" target=\"_blank\" rel=\"noopener noreferrer\">FastAPI</a></p>\n"
      }
    ],
    "related": [
      "post-7270b982-95b7-49e8-817c-ec0fea775b9d"
    ]
  },
  {
    "id": "post-7270b982-95b7-49e8-817c-ec0fea775b9d",
    "title": "从工作流到一个最小 Agent",
    "desc": "用原生 Python 写“请求模型、检查工具调用、执行、回传、停止”循环，设置最大步数并输出执行轨迹。",
    "topic": "ai",
    "tags": [
      "Agent",
      "工具调用",
      "Agent 开发工程师技术栈",
      "A05"
    ],
    "markdown": "## 一个循环里面有哪些决定\n用户问昨日净额。模型可以直接回答、请求指标工具，或要求补充日期。应用读取模型结构化响应，只分派登记过的工具，将结果连同本次调用标识回传。下一轮模型据此继续，直到得到终止响应或预算耗尽。这个循环的状态包含对话、工具结果、累计成本和剩余步骤。\n## 用固定响应走一遍状态转移\n让测试桩依次返回“查 net_paid”、“根据 7000 分输出 70 元”。第一次调用后检查工具参数与授权，第二次检查单位。再让桩持续返回完全相同的工具请求：重复检测或最大步数应结束任务并保留已有证据。若业务流程永远只有一次固定查询，直接确定性调用可以减少一次决策与一次网络往返。\n\n## 离线跑通两轮\n下面用固定响应替代模型，观察什么时候执行工具、什么时候结束。将第一轮的日期改为其他值，参数校验应当报错，工具没有机会查询未支持的范围。\n```python\nresponses = [{\"tool\":\"get_net\",\"day\":\"12-01\"}, {\"answer\":\"70 元\"}]\nhistory = []\nfor response in responses[:3]:\n    if \"answer\" in response:\n        assert history == [{\"cents\":7000}]\n        print(response[\"answer\"])\n        break\n    if (response[\"tool\"], response[\"day\"]) != (\"get_net\",\"12-01\"):\n        raise ValueError(\"未知工具或无效日期\")\n    history.append({\"cents\":7000})\nelse:\n    raise RuntimeError(\"预算内没有最终响应\")\n```\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "80c7041e569c0a94e0131931c21f583b557dd83a5051aa38ccbe40f7278b9f76",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一个循环里面有哪些决定",
        "html": "<p>用户问昨日净额。模型可以直接回答、请求指标工具，或要求补充日期。应用读取模型结构化响应，只分派登记过的工具，将结果连同本次调用标识回传。下一轮模型据此继续，直到得到终止响应或预算耗尽。这个循环的状态包含对话、工具结果、累计成本和剩余步骤。</p>\n"
      },
      {
        "title": "用固定响应走一遍状态转移",
        "html": "<p>让测试桩依次返回“查 net_paid”、“根据 7000 分输出 70 元”。第一次调用后检查工具参数与授权，第二次检查单位。再让桩持续返回完全相同的工具请求：重复检测或最大步数应结束任务并保留已有证据。若业务流程永远只有一次固定查询，直接确定性调用可以减少一次决策与一次网络往返。</p>\n"
      },
      {
        "title": "离线跑通两轮",
        "html": "<p>下面用固定响应替代模型，观察什么时候执行工具、什么时候结束。将第一轮的日期改为其他值，参数校验应当报错，工具没有机会查询未支持的范围。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>responses = [{&quot;tool&quot;:&quot;get_net&quot;,&quot;day&quot;:&quot;12-01&quot;}, {&quot;answer&quot;:&quot;70 元&quot;}]\nhistory = []\nfor response in responses[:3]:\n    if &quot;answer&quot; in response:\n        assert history == [{&quot;cents&quot;:7000}]\n        print(response[&quot;answer&quot;])\n        break\n    if (response[&quot;tool&quot;], response[&quot;day&quot;]) != (&quot;get_net&quot;,&quot;12-01&quot;):\n        raise ValueError(&quot;未知工具或无效日期&quot;)\n    history.append({&quot;cents&quot;:7000})\nelse:\n    raise RuntimeError(&quot;预算内没有最终响应&quot;)</code></pre></div><p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-f57fb816-5412-4b64-8ea4-a0f31c3405ef"
    ]
  },
  {
    "id": "post-f57fb816-5412-4b64-8ea4-a0f31c3405ef",
    "title": "给 Agent 接入第一把只读工具",
    "desc": "用 Function Calling 对接指标字典，校验参数、处理查无结果，保留每次调用的输入输出。",
    "topic": "ai",
    "tags": [
      "Function",
      "Agent 开发工程师技术栈",
      "A06"
    ],
    "markdown": "## 把工具参数缩小到真实需求\n指标目录工具接收 metric_id，只返回定义、单位、维度和版本。用户身份与可见租户由服务端会话注入。模型给出的工具名也要经过允许列表，参数验证后再读取目录。把完整 SQL 和数据库凭据交给模型会让一个只读字典查询获得过宽能力。\n## 给模型可判读的结果\n查询 net_paid 得到单位“分”、口径“实付减已完成退款”、版本 v2；查询拼错的 net_payd 返回 unknown_metric 与有限候选。超时返回 temporary_error，空结果用独立字段表达。测试最终回答是否引用 v2，是否把超时解释为零收入。每次日志用关联 ID 串起工具调用和最终回答。\n\n## 用一条契约检查目录实现\n```python\ncatalog = {\"net_paid\":{\"unit\":\"分\",\"version\":\"v2\",\"formula\":\"paid - refund\"}}\ndef lookup(metric_id, allowed):\n    if metric_id not in allowed:\n        return {\"status\":\"unavailable\"}\n    entry = catalog.get(metric_id)\n    return {\"status\":\"ok\",\"data\":entry} if entry else {\"status\":\"unknown_metric\"}\nassert lookup(\"net_paid\", set()) == {\"status\":\"unavailable\"}\nassert lookup(\"net_paid\", {\"net_paid\"})[\"data\"][\"unit\"] == \"分\"\n```\n这里的 allowed 代表服务端已判定可查询的指标范围。在有权限的范围内提示名称错误；范围以外统一返回不可用，可减少通过候选名称推知敏感指标的机会。\n\n[OpenAI Python SDK](https://github.com/openai/openai-python)\n",
    "revision": "5f70cbb3fca7b99c9ddeb1e44713ba583e136ed98285bba570605d0b268f4400",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "把工具参数缩小到真实需求",
        "html": "<p>指标目录工具接收 metric_id，只返回定义、单位、维度和版本。用户身份与可见租户由服务端会话注入。模型给出的工具名也要经过允许列表，参数验证后再读取目录。把完整 SQL 和数据库凭据交给模型会让一个只读字典查询获得过宽能力。</p>\n"
      },
      {
        "title": "给模型可判读的结果",
        "html": "<p>查询 net_paid 得到单位“分”、口径“实付减已完成退款”、版本 v2；查询拼错的 net_payd 返回 unknown_metric 与有限候选。超时返回 temporary_error，空结果用独立字段表达。测试最终回答是否引用 v2，是否把超时解释为零收入。每次日志用关联 ID 串起工具调用和最终回答。</p>\n"
      },
      {
        "title": "用一条契约检查目录实现",
        "html": "<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>catalog = {&quot;net_paid&quot;:{&quot;unit&quot;:&quot;分&quot;,&quot;version&quot;:&quot;v2&quot;,&quot;formula&quot;:&quot;paid - refund&quot;}}\ndef lookup(metric_id, allowed):\n    if metric_id not in allowed:\n        return {&quot;status&quot;:&quot;unavailable&quot;}\n    entry = catalog.get(metric_id)\n    return {&quot;status&quot;:&quot;ok&quot;,&quot;data&quot;:entry} if entry else {&quot;status&quot;:&quot;unknown_metric&quot;}\nassert lookup(&quot;net_paid&quot;, set()) == {&quot;status&quot;:&quot;unavailable&quot;}\nassert lookup(&quot;net_paid&quot;, {&quot;net_paid&quot;})[&quot;data&quot;][&quot;unit&quot;] == &quot;分&quot;</code></pre></div><p>这里的 allowed 代表服务端已判定可查询的指标范围。在有权限的范围内提示名称错误；范围以外统一返回不可用，可减少通过候选名称推知敏感指标的机会。</p>\n<p><a href=\"https://github.com/openai/openai-python\" target=\"_blank\" rel=\"noopener noreferrer\">OpenAI Python SDK</a></p>\n"
      }
    ],
    "related": [
      "post-d641c817-a6a7-49c0-85e8-97f09b3a4875"
    ]
  },
  {
    "id": "post-d641c817-a6a7-49c0-85e8-97f09b3a4875",
    "title": "MCP 客户端怎样发现并调用工具",
    "desc": "实现本地 MCP Server，演示初始化、工具发现与调用，并解释工具、资源和提示模板的区别。",
    "topic": "ai",
    "tags": [
      "MCP",
      "工具协议",
      "Agent 开发工程师技术栈",
      "A07"
    ],
    "markdown": "## 从连接到第一次工具调用\n本地客户端可通过 stdio 启动 MCP Server，双方先 initialize 协商协议版本和能力，再完成初始化通知。客户端通过 tools/list 获取工具名和 inputSchema，选择工具后以 tools/call 提交参数。服务日志写到 stderr，stdout 保持协议消息流完整。\n## 三种能力分别给谁用\n把指标口径暴露成可读取的 resource，把按日期查询净额暴露成 tool，把值班调查模板做成 prompt。构造一个只提供目录的服务器，列举工具再查询未知指标，检查客户端是否区分协议错误与工具执行错误。工具被发现只表示可用能力，执行时仍按当前用户、租户和业务范围校验。\n\n[Model Context Protocol](https://modelcontextprotocol.io/specification/)\n",
    "revision": "0c1c7a89f39a3a3e6dc502e88ca2ae8bbbda1062d663a493ef3205cdc5a69216",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "从连接到第一次工具调用",
        "html": "<p>本地客户端可通过 stdio 启动 MCP Server，双方先 initialize 协商协议版本和能力，再完成初始化通知。客户端通过 tools/list 获取工具名和 inputSchema，选择工具后以 tools/call 提交参数。服务日志写到 stderr，stdout 保持协议消息流完整。</p>\n"
      },
      {
        "title": "三种能力分别给谁用",
        "html": "<p>把指标口径暴露成可读取的 resource，把按日期查询净额暴露成 tool，把值班调查模板做成 prompt。构造一个只提供目录的服务器，列举工具再查询未知指标，检查客户端是否区分协议错误与工具执行错误。工具被发现只表示可用能力，执行时仍按当前用户、租户和业务范围校验。</p>\n<p><a href=\"https://modelcontextprotocol.io/specification/\" target=\"_blank\" rel=\"noopener noreferrer\">Model Context Protocol</a></p>\n"
      }
    ],
    "related": [
      "post-68ab0add-e2d0-4c58-a419-f57516cf581d"
    ]
  },
  {
    "id": "post-68ab0add-e2d0-4c58-a419-f57516cf581d",
    "title": "工具调用的超时、退避、重试与幂等",
    "desc": "分别为只读查询和建单工具定义超时、重试上限与幂等键，记录一次工具动作的完整生命周期。",
    "topic": "ai",
    "tags": [
      "重试",
      "幂等键",
      "Agent",
      "Agent 开发工程师技术栈",
      "A08"
    ],
    "markdown": "## 总时限如何分给多次尝试\n若用户请求还有 3 秒，工具第一次已经用去 2 秒，就不能再给第二次完整的 3 秒。传递绝对截止时间，每次尝试从剩余时间分配超时。对明确可重试的瞬时错误采用有上限的指数退避和抖动，避免多层 SDK 与任务队列分别重试造成次数相乘。\n## 给读和写设置不同恢复条件\n读指标超时可以在预算内再读，但结果需带上查询时间。建单超时可能已经生效。应用在发送前为一次用户意图保存操作 ID，服务端按租户和该键关联记录，同键不同参数判冲突。一个用户主动发起两次相同建单应生成两个 ID。若外部服务没有幂等或查询契约，保留“结果未知”以等待核对。\n\n[AWS 关于幂等 API 的设计](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)\n",
    "revision": "843b23ec7f6198442382ab601ee44ff5a9fcc55fe9afe70a15bda0f4bad18902",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "总时限如何分给多次尝试",
        "html": "<p>若用户请求还有 3 秒，工具第一次已经用去 2 秒，就不能再给第二次完整的 3 秒。传递绝对截止时间，每次尝试从剩余时间分配超时。对明确可重试的瞬时错误采用有上限的指数退避和抖动，避免多层 SDK 与任务队列分别重试造成次数相乘。</p>\n"
      },
      {
        "title": "给读和写设置不同恢复条件",
        "html": "<p>读指标超时可以在预算内再读，但结果需带上查询时间。建单超时可能已经生效。应用在发送前为一次用户意图保存操作 ID，服务端按租户和该键关联记录，同键不同参数判冲突。一个用户主动发起两次相同建单应生成两个 ID。若外部服务没有幂等或查询契约，保留“结果未知”以等待核对。</p>\n<p><a href=\"https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/\" target=\"_blank\" rel=\"noopener noreferrer\">AWS 关于幂等 API 的设计</a></p>\n"
      }
    ],
    "related": [
      "post-bfbecba7-8322-4c3d-be03-82f5d5fe1e59",
      "post-66df5a34-3374-4f0a-8b6f-b6523ac0c8f9"
    ]
  },
  {
    "id": "post-66df5a34-3374-4f0a-8b6f-b6523ac0c8f9",
    "title": "用状态图组织一个多步调查任务",
    "desc": "在 LangGraph 定义状态、分支和终止条件，对照原生循环解释何时需要框架。",
    "topic": "ai",
    "tags": [
      "LangGraph",
      "状态机",
      "Agent 开发工程师技术栈",
      "A09"
    ],
    "markdown": "## 状态中同时保存结论和出处\n调查任务可定义四个节点：解析指标、检索口径、查数、形成报告。状态保存任务 ID、已确认参数、证据列表与待澄清项。缺少日期的边指向澄清，缺少权限的边指向终止。将结果写入结构化状态，才能判断恢复后哪一阶段已完成。\n## 对照线性函数与图\n为同一请求手推路径。若一次查数即可回答，普通函数调用更便于追踪。若有并行检索、等待用户和中途恢复，可在 LangGraph StateGraph 中声明节点、条件边和 END，编译后以同一组固定输入验证。并行节点同时更新列表时要明确合并规则，以免一次写入覆盖另一路证据。\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "09a82178abdc7c177ad4502afb3880586ac091b4569a268c69c9a9215f68f35f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "状态中同时保存结论和出处",
        "html": "<p>调查任务可定义四个节点：解析指标、检索口径、查数、形成报告。状态保存任务 ID、已确认参数、证据列表与待澄清项。缺少日期的边指向澄清，缺少权限的边指向终止。将结果写入结构化状态，才能判断恢复后哪一阶段已完成。</p>\n"
      },
      {
        "title": "对照线性函数与图",
        "html": "<p>为同一请求手推路径。若一次查数即可回答，普通函数调用更便于追踪。若有并行检索、等待用户和中途恢复，可在 LangGraph StateGraph 中声明节点、条件边和 END，编译后以同一组固定输入验证。并行节点同时更新列表时要明确合并规则，以免一次写入覆盖另一路证据。</p>\n<p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-df6f8aea-4f19-49a8-bf09-9c3ec241cbfc"
    ]
  },
  {
    "id": "post-df6f8aea-4f19-49a8-bf09-9c3ec241cbfc",
    "title": "用持久化检查点实现人工审批与任务恢复",
    "desc": "用 LangGraph 的中断、持久化和恢复机制，把审批结果绑定到待执行参数，跑通一次跨进程续办。",
    "topic": "ai",
    "tags": [
      "LangGraph",
      "人工审批",
      "Agent 开发工程师技术栈",
      "A10"
    ],
    "markdown": "## 暂停时究竟保存什么\n把待执行动作、规范化参数、操作者、租户和过期时间写入持久化状态。在 LangGraph 为图配置持久化 checkpointer，按 thread_id 找回同一执行，使用 interrupt 暂停，再以对应恢复命令提交审批。恢复节点可能从头执行，放在中断前的外部动作需要能安全重入。\n## 审批绑定具体的操作\n用户同意给 A 商户创建一张工单后，若参数变为 B，就必须重新核验并获得对应授权。测试时在审批前重启、审批后发请求前重启、外部已提交后重启各一次。检查工单数和授权记录一致。线程 ID 适合定位状态，实际授权应由当前会话和服务端策略决定。\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "6962985e99afaaa2912cf43513237005185860d971ad6b6f2183587bc3ca42bd",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "暂停时究竟保存什么",
        "html": "<p>把待执行动作、规范化参数、操作者、租户和过期时间写入持久化状态。在 LangGraph 为图配置持久化 checkpointer，按 thread_id 找回同一执行，使用 interrupt 暂停，再以对应恢复命令提交审批。恢复节点可能从头执行，放在中断前的外部动作需要能安全重入。</p>\n"
      },
      {
        "title": "审批绑定具体的操作",
        "html": "<p>用户同意给 A 商户创建一张工单后，若参数变为 B，就必须重新核验并获得对应授权。测试时在审批前重启、审批后发请求前重启、外部已提交后重启各一次。检查工单数和授权记录一致。线程 ID 适合定位状态，实际授权应由当前会话和服务端策略决定。</p>\n<p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-4f727f09-c396-492a-a24a-0c9841c6c183",
      "post-d1cb0d82-32fb-44ae-8443-fd79d37245aa"
    ]
  },
  {
    "id": "post-d1cb0d82-32fb-44ae-8443-fd79d37245aa",
    "title": "会话记忆该记什么，又该何时删除",
    "desc": "用 PostgreSQL 管会话、Redis 管短期缓存，演练摘要压缩、租户隔离与删除。",
    "topic": "ai",
    "tags": [
      "PostgreSQL",
      "Redis",
      "记忆",
      "Agent 开发工程师技术栈",
      "A11"
    ],
    "markdown": "## 三种信息有不同寿命\n对话原文用于回放，摘要帮助缩短上下文，用户确认的长期偏好可以跨会话使用。给每条记忆记录来源、租户、用户、创建与过期时间。一次临时查询“这次用美元”若被提升为永久偏好，会悄悄改变后续所有报表的解释。\n## 删除要沿派生链传播\nPostgreSQL 保存带版本的记录，Redis 缓存键包含租户与版本。假设删掉一条原文后摘要仍保留手机号，仅删主表并未完成删除。记录摘要与向量的源 ID，删除时重建受影响摘要并清缓存。用两个租户的同名用户验收隔离，再从新会话检索刚删除的内容。\n\n[Redis](https://redis.io/docs/latest/)\n",
    "revision": "ec87d37594c8ef71f861bfab10ca758e33434e8697f8390bfe7ceec850e9e44b",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "三种信息有不同寿命",
        "html": "<p>对话原文用于回放，摘要帮助缩短上下文，用户确认的长期偏好可以跨会话使用。给每条记忆记录来源、租户、用户、创建与过期时间。一次临时查询“这次用美元”若被提升为永久偏好，会悄悄改变后续所有报表的解释。</p>\n"
      },
      {
        "title": "删除要沿派生链传播",
        "html": "<p>PostgreSQL 保存带版本的记录，Redis 缓存键包含租户与版本。假设删掉一条原文后摘要仍保留手机号，仅删主表并未完成删除。记录摘要与向量的源 ID，删除时重建受影响摘要并清缓存。用两个租户的同名用户验收隔离，再从新会话检索刚删除的内容。</p>\n<p><a href=\"https://redis.io/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Redis</a></p>\n"
      }
    ],
    "related": [
      "post-a8c927af-5d50-48c2-a924-ea4d9a76ebe3"
    ]
  },
  {
    "id": "post-a8c927af-5d50-48c2-a924-ea4d9a76ebe3",
    "title": "一份经常更新的手册如何进入知识库",
    "desc": "解析 Markdown、HTML 和 PDF，保留标题、页码、版本与权限标签，验证更新与删除能传播到索引。",
    "topic": "ai",
    "tags": [
      "RAG",
      "文档摄取",
      "Agent 开发工程师技术栈",
      "A12"
    ],
    "markdown": "## 给段落一个可追溯的地址\n同一退款政策可能来自 Markdown 标题、HTML 表格或 PDF 跨页段落。解析时保留文档 ID、版本、标题路径、页码或锚点、访问范围。PDF 扫描页需要 OCR，表格行还需继承表头，否则检索到“30”时无法判断是天数还是金额。\n## 新版本到达时如何切换\n对内容和解析配置一起计算指纹，变化才重建索引。先完成新版本全部分块并校验，再切换可见版本，异步回收旧块。文档删除或权限收回需要同步阻止查询命中旧版本。用“退款期限从 7 天改到 14 天”做回归，检查查询结果、缓存和引用链接是否指向同一版手册。\n\n[PostgreSQL](https://www.postgresql.org/docs/current/)\n",
    "revision": "3b4182e9cf3a6a8f994d835f7983700066f0c0b703cb6c8ef783930ce797407f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "给段落一个可追溯的地址",
        "html": "<p>同一退款政策可能来自 Markdown 标题、HTML 表格或 PDF 跨页段落。解析时保留文档 ID、版本、标题路径、页码或锚点、访问范围。PDF 扫描页需要 OCR，表格行还需继承表头，否则检索到“30”时无法判断是天数还是金额。</p>\n"
      },
      {
        "title": "新版本到达时如何切换",
        "html": "<p>对内容和解析配置一起计算指纹，变化才重建索引。先完成新版本全部分块并校验，再切换可见版本，异步回收旧块。文档删除或权限收回需要同步阻止查询命中旧版本。用“退款期限从 7 天改到 14 天”做回归，检查查询结果、缓存和引用链接是否指向同一版手册。</p>\n<p><a href=\"https://www.postgresql.org/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">PostgreSQL</a></p>\n"
      }
    ],
    "related": [
      "post-0564125a-3fb8-48d6-a60d-6227666844b2"
    ]
  },
  {
    "id": "post-0564125a-3fb8-48d6-a60d-6227666844b2",
    "title": "Embedding 和切块如何一起选",
    "desc": "用 pgvector 对比固定长度和按章节切块，测量相邻段落混淆与引用定位误差。",
    "topic": "ai",
    "tags": [
      "Embedding",
      "pgvector",
      "Agent 开发工程师技术栈",
      "A13"
    ],
    "markdown": "## 切块改变了模型实际看到的意思\n“例外：定制品不适用”若被切在下一段，退款时限块会失去限制条件。按章节切分时保留标题和相邻限定语，以稳定的段落 ID 标注证据。过度重叠又会让前五名都是同一段的近似副本，压缩其他证据的空间。\n## 在固定题集上换一个参数\n在 pgvector 写入同一嵌入模型、维度和归一化规则的向量。先以精确查询为基线，分别测试短块、章节块，再单独引入近似索引。记录证据覆盖率、重复块比例和索引大小。相似度排序与索引的距离算子需要匹配；切换模型后先建独立索引再迁移，避免新旧向量混搜。\n\n[pgvector](https://github.com/pgvector/pgvector)\n",
    "revision": "1ba1d34db0dc5dfff9548f79254a301fd5873978d04812b3ceac5a360166e658",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "切块改变了模型实际看到的意思",
        "html": "<p>“例外：定制品不适用”若被切在下一段，退款时限块会失去限制条件。按章节切分时保留标题和相邻限定语，以稳定的段落 ID 标注证据。过度重叠又会让前五名都是同一段的近似副本，压缩其他证据的空间。</p>\n"
      },
      {
        "title": "在固定题集上换一个参数",
        "html": "<p>在 pgvector 写入同一嵌入模型、维度和归一化规则的向量。先以精确查询为基线，分别测试短块、章节块，再单独引入近似索引。记录证据覆盖率、重复块比例和索引大小。相似度排序与索引的距离算子需要匹配；切换模型后先建独立索引再迁移，避免新旧向量混搜。</p>\n<p><a href=\"https://github.com/pgvector/pgvector\" target=\"_blank\" rel=\"noopener noreferrer\">pgvector</a></p>\n"
      }
    ],
    "related": [
      "post-c9a4b8a3-8bb7-4cb0-9aed-1d2c5977d60f"
    ]
  },
  {
    "id": "post-c9a4b8a3-8bb7-4cb0-9aed-1d2c5977d60f",
    "title": "从 BM25 和向量检索到混合召回与重排",
    "desc": "在同一语料上实现两路召回、RRF 融合及 reranker，逐步检查候选集和最终排名。",
    "topic": "ai",
    "tags": [
      "BM25",
      "RRF",
      "重排",
      "Agent 开发工程师技术栈",
      "A14"
    ],
    "markdown": "## 两份列表怎样合并\n编号 ERR-104 在 BM25 的词项匹配中容易靠前，“不让付款了”和“支付受限”则可能更依赖语义检索。两路原始分数的量纲不同。RRF 按名次合并，对每路中出现的文档累加 1/(k+rank)。同一段落在两路都靠前会得到双份贡献。\n## 重排器看不到候选之外的证据\n先用确定的段落 ID 去重，再把有限数量的候选交给交叉编码器。逐题保存两路初始名次、融合名次与最终名次。如果金标从未进入任何初始列表，调重排参数无从改善。索引和语料版本、授权过滤、候选数量与最终上下文预算都保持一致，才能解释两种结果的差异。\n\n## 手算一次融合得分\n```python\nfrom collections import Counter\nscores = Counter()\nfor ranking in [[\"编号手册\",\"退款规则\"], [\"退款规则\",\"活动说明\"]]:\n    for position, doc in enumerate(ranking, 1):\n        scores[doc] += 1 / (60 + position)\nprint(scores.most_common(1)[0][0])\nassert scores.most_common(1)[0][0] == \"退款规则\"\n```\n两路分别排第二和第一的退款规则获得 1/62 + 1/61。这里只证明融合实现符合定义；若输入查询是精确故障编号，还需用标注比较编号手册是否被错误降级。\n\n[Introduction to Information Retrieval](https://nlp.stanford.edu/IR-book/)\n",
    "revision": "07546d4fc46fa79571897d78dc154a0380ab42bc556dd0c37fc65c57c6a8893e",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "两份列表怎样合并",
        "html": "<p>编号 ERR-104 在 BM25 的词项匹配中容易靠前，“不让付款了”和“支付受限”则可能更依赖语义检索。两路原始分数的量纲不同。RRF 按名次合并，对每路中出现的文档累加 1/(k+rank)。同一段落在两路都靠前会得到双份贡献。</p>\n"
      },
      {
        "title": "重排器看不到候选之外的证据",
        "html": "<p>先用确定的段落 ID 去重，再把有限数量的候选交给交叉编码器。逐题保存两路初始名次、融合名次与最终名次。如果金标从未进入任何初始列表，调重排参数无从改善。索引和语料版本、授权过滤、候选数量与最终上下文预算都保持一致，才能解释两种结果的差异。</p>\n"
      },
      {
        "title": "手算一次融合得分",
        "html": "<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>from collections import Counter\nscores = Counter()\nfor ranking in [[&quot;编号手册&quot;,&quot;退款规则&quot;], [&quot;退款规则&quot;,&quot;活动说明&quot;]]:\n    for position, doc in enumerate(ranking, 1):\n        scores[doc] += 1 / (60 + position)\nprint(scores.most_common(1)[0][0])\nassert scores.most_common(1)[0][0] == &quot;退款规则&quot;</code></pre></div><p>两路分别排第二和第一的退款规则获得 1/62 + 1/61。这里只证明融合实现符合定义；若输入查询是精确故障编号，还需用标注比较编号手册是否被错误降级。</p>\n<p><a href=\"https://nlp.stanford.edu/IR-book/\" target=\"_blank\" rel=\"noopener noreferrer\">Introduction to Information Retrieval</a></p>\n"
      }
    ],
    "related": [
      "post-8cd7dbc1-d0b7-480a-ac7e-5647935a0b7c",
      "post-e9cd09df-dded-442c-be48-3eefff9d2859"
    ]
  },
  {
    "id": "post-db68069c-9193-4f48-863f-46393b6ea87a",
    "title": "让知识助手给出可核查的引用",
    "desc": "将证据段落连到来源和版本，对三类问题验收引用正确性、证据不足提示与澄清行为。",
    "topic": "ai",
    "tags": [
      "RAG",
      "引用",
      "Agent 开发工程师技术栈",
      "A16"
    ],
    "markdown": "## 引用必须指向足以支撑主张的原文\n手册只写“可在售后页申请退款”，就只能支持申请入口，不能推导“3 天内到账”。让生成器在每项可核查主张旁输出证据段落 ID。应用验证 ID 确实来自本次授权检索，并解析为指定版本和段落，而非任意一个看似合理的链接。\n## 三类问题分别验收\n用“在哪里申请”、“多久到账”、“哪个渠道的时效”作为有证据、无证据与需澄清的样例。评分时分开检查引用存在、文本能否蕴含结论、所有关键结论是否都有引用。若两版政策冲突，展示生效日期并按问题时间选择；不能判定时保留冲突，避免把两个来源拼成一条新规定。\n\n[Introduction to Information Retrieval](https://nlp.stanford.edu/IR-book/)\n",
    "revision": "10dede8874c0491ebf8cb573b36c76fd8280fac4042fad8883528a409491561e",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "引用必须指向足以支撑主张的原文",
        "html": "<p>手册只写“可在售后页申请退款”，就只能支持申请入口，不能推导“3 天内到账”。让生成器在每项可核查主张旁输出证据段落 ID。应用验证 ID 确实来自本次授权检索，并解析为指定版本和段落，而非任意一个看似合理的链接。</p>\n"
      },
      {
        "title": "三类问题分别验收",
        "html": "<p>用“在哪里申请”、“多久到账”、“哪个渠道的时效”作为有证据、无证据与需澄清的样例。评分时分开检查引用存在、文本能否蕴含结论、所有关键结论是否都有引用。若两版政策冲突，展示生效日期并按问题时间选择；不能判定时保留冲突，避免把两个来源拼成一条新规定。</p>\n<p><a href=\"https://nlp.stanford.edu/IR-book/\" target=\"_blank\" rel=\"noopener noreferrer\">Introduction to Information Retrieval</a></p>\n"
      }
    ],
    "related": [
      "post-6166209d-814b-4a88-91e1-a1deb5519220"
    ]
  },
  {
    "id": "post-6166209d-814b-4a88-91e1-a1deb5519220",
    "title": "长任务何时需要先列计划",
    "desc": "实现计划与执行分离，遇到缺失指标时重新规划，用步数、耗时和完成率对比直接执行。",
    "topic": "ai",
    "tags": [
      "Agent",
      "规划",
      "Agent 开发工程师技术栈",
      "A17"
    ],
    "markdown": "## 能观察中间结果的任务才需要调整计划\n调查成交额时，先确定指标口径，再对齐日结和实时输入位置，最后按渠道分解差额。若源批次尚未到齐，后续“按渠道解释业务下降”就失去前提，应转为检查新鲜度或等待输入。\n## 用预算约束重新规划\n将每一步保存为目标、所需证据、可用工具和退出条件，执行后记录证据与未解决项。重复得到相同失败原因时停止重排计划。与直接工具循环对照时，固定模型、权限和总调用预算，分别测简单查询与多阶段调查。对简单题，多次规划的延迟应计入总体代价。\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "e3e76638391c56861eefb9b1732611d7f8f9e21cffc74ec86c3c9d4167b9a80a",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "能观察中间结果的任务才需要调整计划",
        "html": "<p>调查成交额时，先确定指标口径，再对齐日结和实时输入位置，最后按渠道分解差额。若源批次尚未到齐，后续“按渠道解释业务下降”就失去前提，应转为检查新鲜度或等待输入。</p>\n"
      },
      {
        "title": "用预算约束重新规划",
        "html": "<p>将每一步保存为目标、所需证据、可用工具和退出条件，执行后记录证据与未解决项。重复得到相同失败原因时停止重排计划。与直接工具循环对照时，固定模型、权限和总调用预算，分别测简单查询与多阶段调查。对简单题，多次规划的延迟应计入总体代价。</p>\n<p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-fa805a9f-1703-45fb-9b35-921e8852cbd3"
    ]
  },
  {
    "id": "post-fa805a9f-1703-45fb-9b35-921e8852cbd3",
    "title": "多 Agent 分工是否值得额外的调用",
    "desc": "让检索、分析和校验角色协作，在相同工具权限与预算下对照单 Agent，核查交接时丢失的信息。",
    "topic": "ai",
    "tags": [
      "多",
      "Agent 开发工程师技术栈",
      "A18"
    ],
    "markdown": "## 分工时最容易丢掉口径\n检索角色找到“按支付日统计”，数据角色却按订单创建日出数，校验角色只看到一张漂亮的汇总表。交接对象至少含问题版本、指标定义、输入截止点、证据 ID 与未验证假设。下游缺一项就应请求补齐。\n## 与单 Agent 公平比较\n在相同工具权限、总 token 和超时下，给两种方案同一组可回放请求。分别检查寻找证据、执行查询、推翻错误假设三类任务，统计正确率和交接次数。并行工作能缩短独立任务的关键路径，但多个角色读取同一错误材料会产生相关错误。校验者需要独立证据或可执行断言。\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "39a8949a6a0edf911fd722088daca7e3ba16ba274fff4598b4be9ace7313bc60",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "分工时最容易丢掉口径",
        "html": "<p>检索角色找到“按支付日统计”，数据角色却按订单创建日出数，校验角色只看到一张漂亮的汇总表。交接对象至少含问题版本、指标定义、输入截止点、证据 ID 与未验证假设。下游缺一项就应请求补齐。</p>\n"
      },
      {
        "title": "与单 Agent 公平比较",
        "html": "<p>在相同工具权限、总 token 和超时下，给两种方案同一组可回放请求。分别检查寻找证据、执行查询、推翻错误假设三类任务，统计正确率和交接次数。并行工作能缩短独立任务的关键路径，但多个角色读取同一错误材料会产生相关错误。校验者需要独立证据或可执行断言。</p>\n<p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-502892a0-9265-4f88-95f2-827e079493c9"
    ]
  },
  {
    "id": "post-502892a0-9265-4f88-95f2-827e079493c9",
    "title": "建立第一套 Agent 回归测试集",
    "desc": "用 pytest、工具桩与固定题集分别验收答案、参数和任务完成情况，按题型抽样复核模型评分。",
    "topic": "ai",
    "tags": [
      "pytest",
      "Agent",
      "Agent 开发工程师技术栈",
      "A19"
    ],
    "markdown": "## 给工具轨迹写断言\n固定模型响应与工具回包，先验证应用的确定性分支。若用户无权访问商家 B，则断言目标工具从未收到 B，单看最终文本里的“没有权限”会漏掉先查后拒的错误。对有多种等价路径的题，只断言必须满足的约束，避免把合法的工具顺序锁死。\n## 分开测应用和模型\n第二层用固定版本语料和真实模型做多次运行。记录任务通过、工具参数正确、引用充分、成本与耗时。开放回答可先让模型按准则评分，再按题型抽样人工复核争议样本。回归题按意图划分开发集与留出集，避免同一问题的改写同时参与调参和验收。\n\n[pytest](https://docs.pytest.org/)\n",
    "revision": "1fab0a0e56b244d5a1f00610518045d0bd7861975c79a9cf7f467b7dcaaace6a",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "给工具轨迹写断言",
        "html": "<p>固定模型响应与工具回包，先验证应用的确定性分支。若用户无权访问商家 B，则断言目标工具从未收到 B，单看最终文本里的“没有权限”会漏掉先查后拒的错误。对有多种等价路径的题，只断言必须满足的约束，避免把合法的工具顺序锁死。</p>\n"
      },
      {
        "title": "分开测应用和模型",
        "html": "<p>第二层用固定版本语料和真实模型做多次运行。记录任务通过、工具参数正确、引用充分、成本与耗时。开放回答可先让模型按准则评分，再按题型抽样人工复核争议样本。回归题按意图划分开发集与留出集，避免同一问题的改写同时参与调参和验收。</p>\n<p><a href=\"https://docs.pytest.org/\" target=\"_blank\" rel=\"noopener noreferrer\">pytest</a></p>\n"
      }
    ],
    "related": [
      "post-7f18add9-7c8e-4432-a06e-7bb45b436c61",
      "post-5b6cbf1b-fd4c-4192-b1f0-0dc3d247cc5c"
    ]
  },
  {
    "id": "post-5b6cbf1b-fd4c-4192-b1f0-0dc3d247cc5c",
    "title": "从一次失败回答追到具体工具调用",
    "desc": "用 OpenTelemetry 或 Langfuse 记录 trace、版本和阶段耗时，区分检索失败、工具错误和引用错误。",
    "topic": "ai",
    "tags": [
      "OpenTelemetry",
      "Langfuse",
      "Agent 开发工程师技术栈",
      "A20"
    ],
    "markdown": "## 一次失败由哪一段负责\n同一句“没有数据”可能来自检索空集、权限过滤、查询超时或生成器误读。为一次用户操作创建 trace，将检索、重排、模型、工具各次尝试记录为 span，传递父子关系和任务 ID。为语料、模型、提示和工具各留版本字段。\n## 重建一条关键路径\n按开始和结束时间画出并行检索与串行查询。并行 span 的持续时间不能简单相加。记录候选 ID、返回状态和脱敏错误类别，用请求 ID 找到失败分支。默认不收集原始敏感参数；抽样策略应保留足够的错误样本，同时注明采样率，避免拿偏置样本估计线上错误率。\n\n[OpenTelemetry](https://opentelemetry.io/docs/)\n",
    "revision": "37abfad245dfa49174cd6cac4fe066a3becec5102d49be8a1606ebe41c3d6ecf",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一次失败由哪一段负责",
        "html": "<p>同一句“没有数据”可能来自检索空集、权限过滤、查询超时或生成器误读。为一次用户操作创建 trace，将检索、重排、模型、工具各次尝试记录为 span，传递父子关系和任务 ID。为语料、模型、提示和工具各留版本字段。</p>\n"
      },
      {
        "title": "重建一条关键路径",
        "html": "<p>按开始和结束时间画出并行检索与串行查询。并行 span 的持续时间不能简单相加。记录候选 ID、返回状态和脱敏错误类别，用请求 ID 找到失败分支。默认不收集原始敏感参数；抽样策略应保留足够的错误样本，同时注明采样率，避免拿偏置样本估计线上错误率。</p>\n<p><a href=\"https://opentelemetry.io/docs/\" target=\"_blank\" rel=\"noopener noreferrer\">OpenTelemetry</a></p>\n"
      }
    ],
    "related": [
      "post-c2d450a3-4573-4675-b4c2-34d076bfed25"
    ]
  },
  {
    "id": "post-c2d450a3-4573-4675-b4c2-34d076bfed25",
    "title": "文档里的文字为什么不能替用户授权",
    "desc": "设计可信指令与检索材料的边界，在服务端校验身份、租户和工具权限，用隔离样例验收访问范围。",
    "topic": "ai",
    "tags": [
      "Agent",
      "授权边界",
      "Agent 开发工程师技术栈",
      "A21"
    ],
    "markdown": "## 从读取资料到执行动作要跨过权限检查\n值班手册提供处理流程，但写工单、看某个租户的指标都需要服务端授权。把受信任的控制参数与文档原文分别传递。工具服务从经过身份验证的上下文取得租户，在执行点检查访问范围，索引召回前也限制可用语料。\n## 用两份隔离资料验收\n构造甲乙各一份虚拟手册和一个只有甲权限的测试身份。核对候选段落、工具日志、最终引用和缓存都只含甲资料。对于写操作，复核目标、金额或资源清单，并将批准记录绑定到动作参数。将权限撤销后重跑同一任务，检查恢复执行和缓存命中路径也遵循新权限。\n\n[Model Context Protocol](https://modelcontextprotocol.io/specification/)\n",
    "revision": "89833e0abe11a5559c11d89326ba85539ea407f19332a07c5cd21a7a6bc5edcd",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "从读取资料到执行动作要跨过权限检查",
        "html": "<p>值班手册提供处理流程，但写工单、看某个租户的指标都需要服务端授权。把受信任的控制参数与文档原文分别传递。工具服务从经过身份验证的上下文取得租户，在执行点检查访问范围，索引召回前也限制可用语料。</p>\n"
      },
      {
        "title": "用两份隔离资料验收",
        "html": "<p>构造甲乙各一份虚拟手册和一个只有甲权限的测试身份。核对候选段落、工具日志、最终引用和缓存都只含甲资料。对于写操作，复核目标、金额或资源清单，并将批准记录绑定到动作参数。将权限撤销后重跑同一任务，检查恢复执行和缓存命中路径也遵循新权限。</p>\n<p><a href=\"https://modelcontextprotocol.io/specification/\" target=\"_blank\" rel=\"noopener noreferrer\">Model Context Protocol</a></p>\n"
      }
    ],
    "related": [
      "post-1978409d-2ac3-4f10-bc0c-91b809ffbc76"
    ]
  },
  {
    "id": "post-1978409d-2ac3-4f10-bc0c-91b809ffbc76",
    "title": "一次成功任务花多少钱",
    "desc": "记录每步 Token、工具耗时与重试，比较模型路由、提示缓存和任务缓存对单次成功成本的影响。",
    "topic": "ai",
    "tags": [
      "Token",
      "成本",
      "模型路由",
      "Agent 开发工程师技术栈",
      "A22"
    ],
    "markdown": "## 分母用成功任务数\n假设十个任务花费合计 2 元，其中八个满足验收，则每次成功成本为 0.25 元。只取八次成功调用的账单会隐去失败与重试。把检索、工具、模型输入输出及缓存实际计费项归到同一任务下，区分用户取消和系统失败。\n## 用任务难度决定何时升级模型\n先用小模型处理结构化、可自动校验的问题。遇到歧义、校验失败或证据冲突时转交更强模型。对照时同时报告成功率、每次成功成本和 p95 延迟。任务缓存键包含租户、权限、问题参数与数据版本；实时余额这样的查询还要考虑时效，缓存命中也需要重新授权。\n\n[OpenAI Python SDK](https://github.com/openai/openai-python)\n",
    "revision": "a841314cb7171165cd74fc86a3a9ae3a09b9b3073e4691000ae82ceaa20ce545",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "分母用成功任务数",
        "html": "<p>假设十个任务花费合计 2 元，其中八个满足验收，则每次成功成本为 0.25 元。只取八次成功调用的账单会隐去失败与重试。把检索、工具、模型输入输出及缓存实际计费项归到同一任务下，区分用户取消和系统失败。</p>\n"
      },
      {
        "title": "用任务难度决定何时升级模型",
        "html": "<p>先用小模型处理结构化、可自动校验的问题。遇到歧义、校验失败或证据冲突时转交更强模型。对照时同时报告成功率、每次成功成本和 p95 延迟。任务缓存键包含租户、权限、问题参数与数据版本；实时余额这样的查询还要考虑时效，缓存命中也需要重新授权。</p>\n<p><a href=\"https://github.com/openai/openai-python\" target=\"_blank\" rel=\"noopener noreferrer\">OpenAI Python SDK</a></p>\n"
      }
    ],
    "related": [
      "post-203cbe81-e3b5-48d5-9b04-3df67f77cc85"
    ]
  },
  {
    "id": "post-203cbe81-e3b5-48d5-9b04-3df67f77cc85",
    "title": "把长任务部署成可恢复的服务",
    "desc": "用容器、FastAPI、任务队列与 PostgreSQL 保存状态，验证限流、取消、滚动升级与断线续查。",
    "topic": "ai",
    "tags": [
      "FastAPI",
      "任务队列",
      "Agent 开发工程师技术栈",
      "A23"
    ],
    "markdown": "## 前端连接与任务生命周期解耦\nPOST 接受请求后写入任务记录并返回任务 ID。查询接口读取状态或订阅事件，浏览器断开后仍可续查。要避免“数据库有任务、消息没发出”，可以在同一事务写任务和待发送事件，再由发送器投递，消费者按任务身份处理重复。\n## 恢复一个失去心跳的执行者\n工作进程持有带期限的租约，写状态时提交当前执行代次。旧进程晚到的回包需要被较新的执行代次挡住。取消信号在每个工具前显式检查，已发生的外部动作仍需单独核对。滚动升级时先停止领取新任务，保存检查点，再让兼容版本恢复。\n\n[FastAPI](https://fastapi.tiangolo.com/)\n",
    "revision": "3abb3c06b6fc54366ec4385956e9c911cf2458ced70603ab0a5efcf82e1fbcb6",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "前端连接与任务生命周期解耦",
        "html": "<p>POST 接受请求后写入任务记录并返回任务 ID。查询接口读取状态或订阅事件，浏览器断开后仍可续查。要避免“数据库有任务、消息没发出”，可以在同一事务写任务和待发送事件，再由发送器投递，消费者按任务身份处理重复。</p>\n"
      },
      {
        "title": "恢复一个失去心跳的执行者",
        "html": "<p>工作进程持有带期限的租约，写状态时提交当前执行代次。旧进程晚到的回包需要被较新的执行代次挡住。取消信号在每个工具前显式检查，已发生的外部动作仍需单独核对。滚动升级时先停止领取新任务，保存检查点，再让兼容版本恢复。</p>\n<p><a href=\"https://fastapi.tiangolo.com/\" target=\"_blank\" rel=\"noopener noreferrer\">FastAPI</a></p>\n"
      }
    ],
    "related": [
      "post-96d6af11-6314-4c4d-9ab7-f925978ac7e2"
    ]
  },
  {
    "id": "post-96d6af11-6314-4c4d-9ab7-f925978ac7e2",
    "title": "托管模型与本地推理怎样共用一套验收",
    "desc": "用 vLLM 或托管 API 接入同一接口，针对结构化输出、工具调用、吞吐和硬件条件做兼容性测试。",
    "topic": "ai",
    "tags": [
      "vLLM",
      "推理服务",
      "Agent 开发工程师技术栈",
      "A24"
    ],
    "markdown": "## 相同接口能否满足同一份契约\n准备一组固定请求，分别要求流式输出、结构化字段、工具参数和可控的最大输出。让托管端点与 vLLM 服务走同一个适配层，检查结束信号、解析失败、截断和超时。工具模板、分词器和模型权重版本都能改变相同行为。\n## 用实际请求长度压测\n短问题长回答和长上下文短回答，对预填充、解码和 KV cache 的压力不同。按真实长度分桶，记录首 token 延迟、相邻 token 间隔、吞吐、失败数和显存峰值。并发增加后即使平均吞吐提高，交互用户仍可能遇到更高尾延迟。成本核算要包含本地硬件空闲时段与运维。\n\n[vLLM](https://docs.vllm.ai/)\n",
    "revision": "a5f0d6d3c72306ee817c702b86f2325ec993ba9a5ea36b03a1da940bfe54a04f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "相同接口能否满足同一份契约",
        "html": "<p>准备一组固定请求，分别要求流式输出、结构化字段、工具参数和可控的最大输出。让托管端点与 vLLM 服务走同一个适配层，检查结束信号、解析失败、截断和超时。工具模板、分词器和模型权重版本都能改变相同行为。</p>\n"
      },
      {
        "title": "用实际请求长度压测",
        "html": "<p>短问题长回答和长上下文短回答，对预填充、解码和 KV cache 的压力不同。按真实长度分桶，记录首 token 延迟、相邻 token 间隔、吞吐、失败数和显存峰值。并发增加后即使平均吞吐提高，交互用户仍可能遇到更高尾延迟。成本核算要包含本地硬件空闲时段与运维。</p>\n<p><a href=\"https://docs.vllm.ai/\" target=\"_blank\" rel=\"noopener noreferrer\">vLLM</a></p>\n"
      }
    ],
    "related": [
      "post-0285ee2b-223d-4e6e-9041-60ed087ddc89"
    ]
  },
  {
    "id": "post-0285ee2b-223d-4e6e-9041-60ed087ddc89",
    "title": "做一个只读的数据问答 Agent",
    "desc": "从指标目录和白名单查询模板生成参数，强制行数与时间限制，让回答附口径和查询时间。",
    "topic": "ai",
    "tags": [
      "SQL",
      "只读",
      "Agent 开发工程师技术栈",
      "A25"
    ],
    "markdown": "## 把指标说明变成有限查询接口\n为 net_paid 定义版本、单位、时区、允许维度和参数化 SQL 模板。模型只选择指标与参数，应用把商家范围从会话注入，数据库账户只读，并设置语句时限和最大日期跨度。结果行数小不代表扫描小，聚合之前仍可能读完整张表。\n## 用一个空结果辨别三种含义\n对已完成日、未到齐日与无权限商家分别查询。零成交应返回计数为零且数据完整；缺批返回 incomplete；权限不足不返回可推断他人业务的数值。最终回答应同时带单位、时间范围、口径版本和查询时间，保留参数供同权限人员复核。\n\n[PostgreSQL](https://www.postgresql.org/docs/current/)\n",
    "revision": "f1386bfb8610d7168f4e67e62f8799be762917de84aa1875c607effae8a1a16f",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "把指标说明变成有限查询接口",
        "html": "<p>为 net_paid 定义版本、单位、时区、允许维度和参数化 SQL 模板。模型只选择指标与参数，应用把商家范围从会话注入，数据库账户只读，并设置语句时限和最大日期跨度。结果行数小不代表扫描小，聚合之前仍可能读完整张表。</p>\n"
      },
      {
        "title": "用一个空结果辨别三种含义",
        "html": "<p>对已完成日、未到齐日与无权限商家分别查询。零成交应返回计数为零且数据完整；缺批返回 incomplete；权限不足不返回可推断他人业务的数值。最终回答应同时带单位、时间范围、口径版本和查询时间，保留参数供同权限人员复核。</p>\n<p><a href=\"https://www.postgresql.org/docs/current/\" target=\"_blank\" rel=\"noopener noreferrer\">PostgreSQL</a></p>\n"
      }
    ],
    "related": [
      "post-f99281e5-054b-4eb1-9bf9-dee57d7db5b2"
    ]
  },
  {
    "id": "post-f99281e5-054b-4eb1-9bf9-dee57d7db5b2",
    "title": "知识库助手从提交到上线要过哪些测试",
    "desc": "将摄取、检索、引用、权限和回归集串进 CI，产出可部署的服务与版本报告。",
    "topic": "ai",
    "tags": [
      "RAG",
      "CI",
      "Agent 开发工程师技术栈",
      "A26"
    ],
    "markdown": "## 把输入资料也纳入发布版本\n固定一套小语料，包含生效政策、已过期政策、限制访问的附录和一张表格。CI 从原始文件重新解析并建临时索引，用固定题检查段落来源、版本、权限及引用，记录失败样本。只在现成索引上测问答会漏掉摄取回归。\n## 在切流前演练回退\n新版本通过后先在影子流量上回放脱敏请求，记录成功率、拒答与延迟。让查询端通过索引别名切换，保留可恢复的旧模型配置、语料快照与索引。权限撤销是独立的实时约束，回退内容版本也必须继续应用当前访问策略。\n\n[pytest](https://docs.pytest.org/)\n",
    "revision": "ed5f5bb7dc5c426fb5289a866187896dd55cdecc5c76415eec69ad7194c4d482",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "把输入资料也纳入发布版本",
        "html": "<p>固定一套小语料，包含生效政策、已过期政策、限制访问的附录和一张表格。CI 从原始文件重新解析并建临时索引，用固定题检查段落来源、版本、权限及引用，记录失败样本。只在现成索引上测问答会漏掉摄取回归。</p>\n"
      },
      {
        "title": "在切流前演练回退",
        "html": "<p>新版本通过后先在影子流量上回放脱敏请求，记录成功率、拒答与延迟。让查询端通过索引别名切换，保留可恢复的旧模型配置、语料快照与索引。权限撤销是独立的实时约束，回退内容版本也必须继续应用当前访问策略。</p>\n<p><a href=\"https://docs.pytest.org/\" target=\"_blank\" rel=\"noopener noreferrer\">pytest</a></p>\n"
      }
    ],
    "related": [
      "post-140f404e-460a-49ee-903e-4e47d5e3ba79"
    ]
  },
  {
    "id": "post-140f404e-460a-49ee-903e-4e47d5e3ba79",
    "title": "如何灰度发布新的提示词、模型或工具",
    "desc": "对固定历史请求做离线回放，设计小流量对照，按任务成功率、成本和延迟制定回退条件。",
    "topic": "ai",
    "tags": [
      "灰度发布",
      "LLM",
      "Agent 开发工程师技术栈",
      "A27"
    ],
    "markdown": "## 每次只让一个变化难以混淆\n同时换模型、提示词和检索器，出现退化时很难定位。给每次运行记录三者版本，离线回放固定题，再按稳定用户或租户分桶做小流量对照。对会产生外部写入的任务，影子请求使用记录回放或隔离工具，避免动作重复。\n## 提前定义何时撤回\n将错误写操作、跨租户读等设为独立阻断项。普通任务报告成对修好与退化数量、样本规模和置信区间，成本与 p95 延迟单列。回退时恢复版本组合并核对已执行动作，已产生的外部副作用需要补偿或人工复核。\n\n[OpenTelemetry](https://opentelemetry.io/docs/)\n",
    "revision": "9f8ee01c5fc50ccda826b3ecd9b1025f1d951a6c9b180711f521cb5bf9f63bc7",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "每次只让一个变化难以混淆",
        "html": "<p>同时换模型、提示词和检索器，出现退化时很难定位。给每次运行记录三者版本，离线回放固定题，再按稳定用户或租户分桶做小流量对照。对会产生外部写入的任务，影子请求使用记录回放或隔离工具，避免动作重复。</p>\n"
      },
      {
        "title": "提前定义何时撤回",
        "html": "<p>将错误写操作、跨租户读等设为独立阻断项。普通任务报告成对修好与退化数量、样本规模和置信区间，成本与 p95 延迟单列。回退时恢复版本组合并核对已执行动作，已产生的外部副作用需要补偿或人工复核。</p>\n<p><a href=\"https://opentelemetry.io/docs/\" target=\"_blank\" rel=\"noopener noreferrer\">OpenTelemetry</a></p>\n"
      }
    ],
    "related": [
      "post-07fb6a6d-bf98-41e5-a776-6828548f1419"
    ]
  },
  {
    "id": "post-07fb6a6d-bf98-41e5-a776-6828548f1419",
    "title": "毕业实战 · 让数据 Agent 调查成交额变化",
    "desc": "串联只读指标接口、日结表和手册，交付一份包含取数时间、SQL 参数、口径与出处的调查报告。",
    "topic": "ai",
    "tags": [
      "Agent",
      "指标归因",
      "Agent 开发工程师技术栈",
      "A28"
    ],
    "markdown": "## 把一句调查请求拆成可核查的问题\n先确认“昨天”所在时区、“成交额”是否扣退款以及对比基准。再调用只读接口取得实时和日结的输入截止位置。若位置不同，查询共同前缀并按商户、渠道拆解差额。所有数值记录指标版本、SQL 参数与生成时间。\n## 写出可复核的报告\n给示例输入：上一日净额 100，目标日日结 90，看板只显示 80，共同前缀为 80，另有 10 元在稍后入账。报告应分开描述已证实的 10 元展示滞后和日结相对上一日的 10 元下降。后者要解释原因还需流量、转化或退款构成等证据。资料不齐就列出待验证假设与下一条查询。\n\n[dbt](https://docs.getdbt.com/docs)\n",
    "revision": "8a00fd0e8a3cfac917f1e1c3ee38103a204a78058165bbb87c3d136c11450f56",
    "authored": true,
    "level": "技术栈",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "把一句调查请求拆成可核查的问题",
        "html": "<p>先确认“昨天”所在时区、“成交额”是否扣退款以及对比基准。再调用只读接口取得实时和日结的输入截止位置。若位置不同，查询共同前缀并按商户、渠道拆解差额。所有数值记录指标版本、SQL 参数与生成时间。</p>\n"
      },
      {
        "title": "写出可复核的报告",
        "html": "<p>给示例输入：上一日净额 100，目标日日结 90，看板只显示 80，共同前缀为 80，另有 10 元在稍后入账。报告应分开描述已证实的 10 元展示滞后和日结相对上一日的 10 元下降。后者要解释原因还需流量、转化或退款构成等证据。资料不齐就列出待验证假设与下一条查询。</p>\n<p><a href=\"https://docs.getdbt.com/docs\" target=\"_blank\" rel=\"noopener noreferrer\">dbt</a></p>\n"
      }
    ],
    "related": [
      "post-323cca5b-7f5e-4a23-b9ce-52213554e8d0",
      "post-140f404e-460a-49ee-903e-4e47d5e3ba79"
    ]
  },
  {
    "id": "post-69bd3e60-4d3a-4325-9022-c03b1d8fac52",
    "title": "MySQL 快照切到 binlog 时，怎样证明没有漏单",
    "desc": "在初始一致性快照期间交错写入、更新与删除。固定源端终止位点，对目标逐键比对，单列重复投递与最终状态偏差。",
    "topic": "data",
    "tags": [
      "CDC",
      "Debezium",
      "对账",
      "工程问题总结",
      "C01"
    ],
    "markdown": "## 为什么“收到的行数相等”还可能漏单\n快照期间，订单 A 从 100 改成 80，B 被删除，C 新增。如果 B 仍留在目标而 C 没被采到，两边行数相等。若 A 的快照旧值在更新事件之后抵达，还可能覆盖正确的新值。验收必须同时关心键、存在状态和版本，分别检查投递重复和最终状态偏差。\n## 构造一个能观察到的切换点\n在隔离实例中建带主键的表，先写入 A、B。让连接器执行其支持的一致性初始快照，保存源端位置与快照状态。另一个连接在快照期间用一个事务更新 A、删除 B、新建 C，提交后再写一条哨兵记录，然后暂停写入。等待相关分区都处理到终止位置，不能只凭一个分区见到哨兵就宣布全表追平。\n## 用双向差集给出证据\n把冻结后的源状态和目标状态分别导出成 (id,version,cents)，在同一分析库里运行以下两个方向。前者能查到漏行和错误值，后者能查到多余行和未传播的删除。用逐键差异定位 A、B、C，比直接比较总金额更有解释力。\n```sql\nSELECT id,version,cents FROM src EXCEPT SELECT id,version,cents FROM dst;\nSELECT id,version,cents FROM dst EXCEPT SELECT id,version,cents FROM src;\n```\n## 出现偏差后查什么\n保留连接器恢复位置、主键对应的 Kafka 分区及 offset、目标提交记录。若日志里有删除而目标仍有 B，优先检查消费端对 op=d 与 tombstone 的分支。若连接器恢复需要的源日志已过期，选取新的可验证起点重建；仅跳到最新位置会留下不可证明的缺口。\n\n[Debezium MySQL Connector](https://debezium.io/documentation/reference/stable/connectors/mysql.html)\n",
    "revision": "c093fa88e6f6574cf0055b41a41d0a41b44e4b3b43ae13e4765cb5020b36c607",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "为什么“收到的行数相等”还可能漏单",
        "html": "<p>快照期间，订单 A 从 100 改成 80，B 被删除，C 新增。如果 B 仍留在目标而 C 没被采到，两边行数相等。若 A 的快照旧值在更新事件之后抵达，还可能覆盖正确的新值。验收必须同时关心键、存在状态和版本，分别检查投递重复和最终状态偏差。</p>\n"
      },
      {
        "title": "构造一个能观察到的切换点",
        "html": "<p>在隔离实例中建带主键的表，先写入 A、B。让连接器执行其支持的一致性初始快照，保存源端位置与快照状态。另一个连接在快照期间用一个事务更新 A、删除 B、新建 C，提交后再写一条哨兵记录，然后暂停写入。等待相关分区都处理到终止位置，不能只凭一个分区见到哨兵就宣布全表追平。</p>\n"
      },
      {
        "title": "用双向差集给出证据",
        "html": "<p>把冻结后的源状态和目标状态分别导出成 (id,version,cents)，在同一分析库里运行以下两个方向。前者能查到漏行和错误值，后者能查到多余行和未传播的删除。用逐键差异定位 A、B、C，比直接比较总金额更有解释力。</p>\n<div class=\"code-block\"><div class=\"code-top\">sql</div><pre><code>SELECT id,version,cents FROM src EXCEPT SELECT id,version,cents FROM dst;\nSELECT id,version,cents FROM dst EXCEPT SELECT id,version,cents FROM src;</code></pre></div>"
      },
      {
        "title": "出现偏差后查什么",
        "html": "<p>保留连接器恢复位置、主键对应的 Kafka 分区及 offset、目标提交记录。若日志里有删除而目标仍有 B，优先检查消费端对 op=d 与 tombstone 的分支。若连接器恢复需要的源日志已过期，选取新的可验证起点重建；仅跳到最新位置会留下不可证明的缺口。</p>\n<p><a href=\"https://debezium.io/documentation/reference/stable/connectors/mysql.html\" target=\"_blank\" rel=\"noopener noreferrer\">Debezium MySQL Connector</a></p>\n"
      }
    ],
    "related": [
      "post-269c46a5-8454-4e63-b614-09ccc7bb1e69",
      "post-9897f8df-1bed-43d0-a0b9-544b8b39d9ce"
    ]
  },
  {
    "id": "post-9897f8df-1bed-43d0-a0b9-544b8b39d9ce",
    "title": "Spark 最慢的那个 Task，值得为它给热点键加盐吗",
    "desc": "固定集群和输入量，逐级提高单一商家的占比。比较 AQE 与加盐后二次聚合的尾部耗时、溢写和总 CPU 时间，校验聚合结果。",
    "topic": "data",
    "tags": [
      "Spark",
      "AQE",
      "数据倾斜",
      "工程问题总结",
      "C02"
    ],
    "markdown": "## 总时长被一个分区拖长\n假设订单按商户键聚合，大部分商户很小，某个商户占一半记录。先看慢 Task 的输入行数、Shuffle Read、spill、GC 与机器分布。慢在个别机器但读取量正常，可能是节点异常；同一热点分区换机器仍慢，才值得深入键分布。\n## 三组对照怎样安排\n固定集群、输入文件数和随机种子，逐级提高热点占比。先跑普通聚合，再观察 AQE 的最终计划。AQE 的 skew join 优化针对特定 Join，不能假定它会拆开所有单键聚合。最后仅对热点键按稳定流水号哈希分桶，先做 (merchant,bucket) 局部和，再按 merchant 汇总。\n## 加盐引入了什么成本\n若商户 A 的四笔金额为 4、6、8、12，两桶分别得到 10 与 20，第二次合并仍是 30。对均值应传 sum 和 count；对去重人数，简单相加各桶的 distinct 数可能重复计算跨桶用户。Join 加盐还涉及复制小表匹配行，应记录额外 Shuffle 和输出基数。\n## 哪些证据足以选方案\n比较最慢 Task 与中位数耗时之比、作业端到端时长、总 CPU 时间及逐键结果。若热点被摊开但整体耗时上升，检查第二次 Shuffle 和小任务调度成本。只给持续出现且能稳定识别的热点开例外路径，并预留热点名单变化后的回退方式。\n\n[Apache Spark](https://spark.apache.org/docs/latest/)\n",
    "revision": "18296ff7fd18c388e1d87e561515a02974310eebe6eb1f0bd801de53922330b3",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "总时长被一个分区拖长",
        "html": "<p>假设订单按商户键聚合，大部分商户很小，某个商户占一半记录。先看慢 Task 的输入行数、Shuffle Read、spill、GC 与机器分布。慢在个别机器但读取量正常，可能是节点异常；同一热点分区换机器仍慢，才值得深入键分布。</p>\n"
      },
      {
        "title": "三组对照怎样安排",
        "html": "<p>固定集群、输入文件数和随机种子，逐级提高热点占比。先跑普通聚合，再观察 AQE 的最终计划。AQE 的 skew join 优化针对特定 Join，不能假定它会拆开所有单键聚合。最后仅对热点键按稳定流水号哈希分桶，先做 (merchant,bucket) 局部和，再按 merchant 汇总。</p>\n"
      },
      {
        "title": "加盐引入了什么成本",
        "html": "<p>若商户 A 的四笔金额为 4、6、8、12，两桶分别得到 10 与 20，第二次合并仍是 30。对均值应传 sum 和 count；对去重人数，简单相加各桶的 distinct 数可能重复计算跨桶用户。Join 加盐还涉及复制小表匹配行，应记录额外 Shuffle 和输出基数。</p>\n"
      },
      {
        "title": "哪些证据足以选方案",
        "html": "<p>比较最慢 Task 与中位数耗时之比、作业端到端时长、总 CPU 时间及逐键结果。若热点被摊开但整体耗时上升，检查第二次 Shuffle 和小任务调度成本。只给持续出现且能稳定识别的热点开例外路径，并预留热点名单变化后的回退方式。</p>\n<p><a href=\"https://spark.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Spark</a></p>\n"
      }
    ],
    "related": [
      "post-65ce77eb-c20c-4b5e-83ef-d9b14e641b2e",
      "post-50f56b9a-2d0a-45cf-ac0f-a901b68dd45d"
    ]
  },
  {
    "id": "post-50f56b9a-2d0a-45cf-ac0f-a901b68dd45d",
    "title": "Checkpoint 成功了，为什么退款仍可能多记一次",
    "desc": "在 Kafka → Flink → PostgreSQL 链路上对照普通追加和按退款流水去重，分别检查状态恢复、外部提交和逐笔净额。",
    "topic": "data",
    "tags": [
      "Flink",
      "Checkpoint",
      "幂等写入",
      "工程问题总结",
      "C03"
    ],
    "markdown": "## 两笔 30 元不能去掉任何一笔\n订单实付 100 元，退款 R1 和 R2 各 30 元。输入重放可能让外部表看到 R1、R1、R2。全部追加会得到净额 10 元；按“订单号加金额”去重会得到 70 元。按退款流水号且正确提交两笔，才会得到 40 元。\n## 沿时间线找到第二次扣款\nC0 是最近完成的 Checkpoint。R1 在 C0 后进入算子，数据库已提交 R1，但 C1 尚未完成时作业中断。恢复后源从 C0 的位置重放，算子状态也回到 C0；已经对外可见的 R1 没随状态回滚。观察到算子累计为 60 仍不足以证明数据库余额正确。\n## 用最小程序复算三个净额\n```python\nevents = [(\"R1\",\"O1\",30), (\"R1\",\"O1\",30), (\"R2\",\"O1\",30)]\ngross = 100\nappend_only = sum(amount for _, _, amount in events)\nby_order_amount = sum(amount for _, amount in {(o,a) for _,o,a in events})\nby_refund = sum(dict((refund, amount) for refund, _, amount in events).values())\nnet = [gross - x for x in (append_only, by_order_amount, by_refund)]\nassert net == [10, 70, 40]\nprint(net)\n```\n## 数据库事务需要包住哪两步\n给 (tenant,refund_id) 建唯一约束。一次事务中先登记流水，确实插入新行后才更新余额；冲突时核对金额、订单和币种，内容变化转入更正流程。若分两个事务，进程可能在“已登记”与“已扣减”之间中断，之后重放又因唯一键跳过扣减。\n## 集群上怎样验收\n在数据库提交前、提交后且下次 Checkpoint 完成前分别终止测试作业。记录源 offset、Checkpoint ID、数据库流水数和订单净额。两笔有效退款和 40 元余额需同时成立。幂等记录保留期必须覆盖允许的重放窗口；使用事务 Sink 时还要核对具体连接器的恢复协议和事务超时。上面的 Python 校验金额规则，集群故障测试检验连接器行为。\n\n[Apache Flink](https://nightlies.apache.org/flink/flink-docs-stable/)\n",
    "revision": "c639188ec25e27d00370db87c063ce35a1df36094d1a910011ba93a2fba6fc4a",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "两笔 30 元不能去掉任何一笔",
        "html": "<p>订单实付 100 元，退款 R1 和 R2 各 30 元。输入重放可能让外部表看到 R1、R1、R2。全部追加会得到净额 10 元；按“订单号加金额”去重会得到 70 元。按退款流水号且正确提交两笔，才会得到 40 元。</p>\n"
      },
      {
        "title": "沿时间线找到第二次扣款",
        "html": "<p>C0 是最近完成的 Checkpoint。R1 在 C0 后进入算子，数据库已提交 R1，但 C1 尚未完成时作业中断。恢复后源从 C0 的位置重放，算子状态也回到 C0；已经对外可见的 R1 没随状态回滚。观察到算子累计为 60 仍不足以证明数据库余额正确。</p>\n"
      },
      {
        "title": "用最小程序复算三个净额",
        "html": "<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>events = [(&quot;R1&quot;,&quot;O1&quot;,30), (&quot;R1&quot;,&quot;O1&quot;,30), (&quot;R2&quot;,&quot;O1&quot;,30)]\ngross = 100\nappend_only = sum(amount for _, _, amount in events)\nby_order_amount = sum(amount for _, amount in {(o,a) for _,o,a in events})\nby_refund = sum(dict((refund, amount) for refund, _, amount in events).values())\nnet = [gross - x for x in (append_only, by_order_amount, by_refund)]\nassert net == [10, 70, 40]\nprint(net)</code></pre></div>"
      },
      {
        "title": "数据库事务需要包住哪两步",
        "html": "<p>给 (tenant,refund_id) 建唯一约束。一次事务中先登记流水，确实插入新行后才更新余额；冲突时核对金额、订单和币种，内容变化转入更正流程。若分两个事务，进程可能在“已登记”与“已扣减”之间中断，之后重放又因唯一键跳过扣减。</p>\n"
      },
      {
        "title": "集群上怎样验收",
        "html": "<p>在数据库提交前、提交后且下次 Checkpoint 完成前分别终止测试作业。记录源 offset、Checkpoint ID、数据库流水数和订单净额。两笔有效退款和 40 元余额需同时成立。幂等记录保留期必须覆盖允许的重放窗口；使用事务 Sink 时还要核对具体连接器的恢复协议和事务超时。上面的 Python 校验金额规则，集群故障测试检验连接器行为。</p>\n<p><a href=\"https://nightlies.apache.org/flink/flink-docs-stable/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Flink</a></p>\n"
      }
    ],
    "related": [
      "post-b1be11db-6459-4de7-934a-c89267a60732",
      "post-201eafe1-3d4a-472f-84c9-3beb037f7cd5"
    ]
  },
  {
    "id": "post-201eafe1-3d4a-472f-84c9-3beb037f7cd5",
    "title": "Iceberg 改分区后，慢查询该重写哪些旧文件",
    "desc": "保留新旧分区布局，分别追踪 manifest 裁剪、文件数和扫描字节。按查询节省与重写成本决定重写范围，同时核对快照保留窗口。",
    "topic": "data",
    "tags": [
      "Iceberg",
      "扫描成本",
      "工程问题总结",
      "C04"
    ],
    "markdown": "## 分区变细之后为什么昨天还慢\n表从按天分区改为按小时分区后，查询跨度恰好跨过切换日。新文件按小时裁剪，旧文件仍按旧 spec 的日粒度裁剪。先按快照列出每个 spec 的文件数、大小与日期，再用计划确认查询扫描了哪些文件。缓存命中或计划时间变慢，也会表现为相似的用户等待。\n## 算出一次重写的回收周期\n举一个预算例：重写一次花 12 个成本单位，每次查询节省 0.2 个同单位成本，至少 60 次同类查询才能收回重写开销。若剩余保留期只会有 20 次，迁移全部冷分区没有经济依据。这个计算还没计入新旧快照并存期间的存储。\n## 如何发布与撤回\n挑选最热的旧分区做小范围重写，固定快照和查询集，核对行数、逐键金额与扫描量。观察并发写入冲突，按提交协议重试；读者能否回到旧快照取决于保留策略。等验证期和最长读任务结束后再清理历史。不要把快照过期带来的空间收益误算成分区布局优化的速度收益。\n\n[Apache Iceberg](https://iceberg.apache.org/docs/latest/)\n",
    "revision": "e779db7b3ba0f649d432bccecaa6f4727ea337dd4656668566d7ef3d357639aa",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "分区变细之后为什么昨天还慢",
        "html": "<p>表从按天分区改为按小时分区后，查询跨度恰好跨过切换日。新文件按小时裁剪，旧文件仍按旧 spec 的日粒度裁剪。先按快照列出每个 spec 的文件数、大小与日期，再用计划确认查询扫描了哪些文件。缓存命中或计划时间变慢，也会表现为相似的用户等待。</p>\n"
      },
      {
        "title": "算出一次重写的回收周期",
        "html": "<p>举一个预算例：重写一次花 12 个成本单位，每次查询节省 0.2 个同单位成本，至少 60 次同类查询才能收回重写开销。若剩余保留期只会有 20 次，迁移全部冷分区没有经济依据。这个计算还没计入新旧快照并存期间的存储。</p>\n"
      },
      {
        "title": "如何发布与撤回",
        "html": "<p>挑选最热的旧分区做小范围重写，固定快照和查询集，核对行数、逐键金额与扫描量。观察并发写入冲突，按提交协议重试；读者能否回到旧快照取决于保留策略。等验证期和最长读任务结束后再清理历史。不要把快照过期带来的空间收益误算成分区布局优化的速度收益。</p>\n<p><a href=\"https://iceberg.apache.org/docs/latest/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Iceberg</a></p>\n"
      }
    ],
    "related": [
      "post-3d7d936d-4f64-4249-9fc8-00400713da30",
      "post-96ac12cd-b49f-4a04-a066-81e52b774ab5"
    ]
  },
  {
    "id": "post-96ac12cd-b49f-4a04-a066-81e52b774ab5",
    "title": "实时成交额与日结对不上，差额从哪一笔开始",
    "desc": "固定口径、业务日与源端截止位点，按事件键分解重复、晚到和口径差异。输出可复跑的差额归因 SQL 与更正记录。",
    "topic": "data",
    "tags": [
      "流批对账",
      "净成交额",
      "工程问题总结",
      "C05"
    ],
    "markdown": "## 差额为零也值得抽查\n实时重复加了一笔 20 元付款，同时漏掉另一笔 20 元付款，总额会碰巧相等。对账主表应是一张逐事件差异表，聚合只负责展示。先固定时区、币种、退款归属和截止位置；多分区 Kafka 需要保存各分区的终止 offset。\n## 把缺失、重复与值差分开\n假设实时输入为 P1:+100、R1:−30、R1:−30，离线为 P1:+100、R1:−30、P2:+20。实时是 40，离线是 90，离线比实时多 50。按事件号汇总后，R1 的重复贡献 30，P2 的缺失贡献 20。再追 P2 的到达位置，才能区分预期晚到与管道丢失。\n## 单列迟到的更正\n先按共同位置重算一轮，若 P2 在共同位置之后，它属于新增输入。重复的 R1 仍是实现缺陷。发布差异表时附来源位置、首次发现时间、修复版本和业务日，让日结可核查。若出现不同币种、撤销与冲正，先按原始业务动作分类，避免把方向相反的流水相互抵消。\n\n[Apache Kafka](https://kafka.apache.org/documentation/)\n",
    "revision": "ede3da20f3258ad76d49c216ff26a4d9e20cca1f2048442e2f586ffffff9a2e4",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "差额为零也值得抽查",
        "html": "<p>实时重复加了一笔 20 元付款，同时漏掉另一笔 20 元付款，总额会碰巧相等。对账主表应是一张逐事件差异表，聚合只负责展示。先固定时区、币种、退款归属和截止位置；多分区 Kafka 需要保存各分区的终止 offset。</p>\n"
      },
      {
        "title": "把缺失、重复与值差分开",
        "html": "<p>假设实时输入为 P1:+100、R1:−30、R1:−30，离线为 P1:+100、R1:−30、P2:+20。实时是 40，离线是 90，离线比实时多 50。按事件号汇总后，R1 的重复贡献 30，P2 的缺失贡献 20。再追 P2 的到达位置，才能区分预期晚到与管道丢失。</p>\n"
      },
      {
        "title": "单列迟到的更正",
        "html": "<p>先按共同位置重算一轮，若 P2 在共同位置之后，它属于新增输入。重复的 R1 仍是实现缺陷。发布差异表时附来源位置、首次发现时间、修复版本和业务日，让日结可核查。若出现不同币种、撤销与冲正，先按原始业务动作分类，避免把方向相反的流水相互抵消。</p>\n<p><a href=\"https://kafka.apache.org/documentation/\" target=\"_blank\" rel=\"noopener noreferrer\">Apache Kafka</a></p>\n"
      }
    ],
    "related": [
      "post-5ad89301-51c7-499d-8286-36e60241cf52",
      "post-bfbecba7-8322-4c3d-be03-82f5d5fe1e59"
    ]
  },
  {
    "id": "post-bfbecba7-8322-4c3d-be03-82f5d5fe1e59",
    "title": "工具超时后，Agent 可以再开一次工单吗",
    "desc": "分别模拟请求未到达、工单已创建但回执丢失、状态已回写。比较重试、按业务键查询与人工核对的适用条件。",
    "topic": "ai",
    "tags": [
      "Agent",
      "幂等键",
      "工具调用",
      "工程问题总结",
      "C06"
    ],
    "markdown": "## 一句超时包含两种世界\n一项用户授权要为商家 A 创建工单。第一次尝试可能没到工单系统，也可能工单 T17 已经创建但回执丢失。两种状态在客户端都显示超时。模型口头判断“上次失败了”无法提供目标端的提交证据。\n## 将一次授权固定成一个动作\n在任何网络请求之前，应用分配并持久化操作 ID，保存租户、资源、规范化参数摘要和授权版本。模型工具调用 ID、队列投递 ID 与业务操作 ID 分别记录。前两者在重试后可能变化；用户第二次主动发起相同内容的动作，仍应获得新操作 ID。\n## 让并发消费在服务端相遇\n目标端对 (tenant,op_id) 建唯一约束，在同一事务中落工单与可重放回执。遇到唯一键冲突后读取已提交记录，同参数返回原工单，不同参数返回冲突。单纯“先查询、查不到再创建”会在两个并发消费者都查不到时产生两张单。跨服务时需目标端提供等价的原子保障。\n## 一张验收表包含四个窗口\n发送前终止，应能在恢复后提交；服务端提交后回包前终止，应能找回同一工单；收到回包但本地状态未落盘时终止，应能补记成功；两个合法授权的参数完全相同时，应能得到两张单。每组记录授权次数、传输尝试次数、服务端工单数与本地结束状态。\n## 第三方能力决定恢复路径\n有幂等契约时核对键的作用域和保留期；只提供查询时核对索引延迟以及“查无此单”的含义。结果未知期间若无法可靠排除已提交，展示待核对状态和操作号，由人员对账。将自动重试率优化到很高，却增加重复工单，说明指标选错了。\n\n## 用本地 SQLite 重放“建成但没收到回执”\n以下示例以数据库主键约束模拟目标端的幂等能力。第二次尝试沿用第一次授权的操作号，返回同一行。用户再次授权时换成 op-2，就得到第二张工单。\n```python\nimport sqlite3\ndb = sqlite3.connect(\":memory:\")\ndb.execute(\"CREATE TABLE tickets(id INTEGER PRIMARY KEY, tenant TEXT, op TEXT, subject TEXT, UNIQUE(tenant, op))\")\ndef create(tenant, op, subject):\n    with db:\n        db.execute(\"INSERT INTO tickets(tenant,op,subject) VALUES (?,?,?) ON CONFLICT(tenant,op) DO NOTHING\",\n                   (tenant, op, subject))\n        ticket, old = db.execute(\"SELECT id,subject FROM tickets WHERE tenant=? AND op=?\",\n                                 (tenant, op)).fetchone()\n        if old != subject:\n            raise ValueError(\"授权参数已变化\")\n        return ticket\ncreate(\"A\", \"op-1\", \"查账\")  # 调用方未保存这次回执\nassert create(\"A\", \"op-1\", \"查账\") == 1\nassert create(\"A\", \"op-2\", \"查账\") == 2\n```\n\n[AWS 关于幂等 API 的设计](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)\n",
    "revision": "09bbccd5c8127240c3803fd8fd2ad31855e25655eccbdd0db98a2fa619c77baa",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "一句超时包含两种世界",
        "html": "<p>一项用户授权要为商家 A 创建工单。第一次尝试可能没到工单系统，也可能工单 T17 已经创建但回执丢失。两种状态在客户端都显示超时。模型口头判断“上次失败了”无法提供目标端的提交证据。</p>\n"
      },
      {
        "title": "将一次授权固定成一个动作",
        "html": "<p>在任何网络请求之前，应用分配并持久化操作 ID，保存租户、资源、规范化参数摘要和授权版本。模型工具调用 ID、队列投递 ID 与业务操作 ID 分别记录。前两者在重试后可能变化；用户第二次主动发起相同内容的动作，仍应获得新操作 ID。</p>\n"
      },
      {
        "title": "让并发消费在服务端相遇",
        "html": "<p>目标端对 (tenant,op_id) 建唯一约束，在同一事务中落工单与可重放回执。遇到唯一键冲突后读取已提交记录，同参数返回原工单，不同参数返回冲突。单纯“先查询、查不到再创建”会在两个并发消费者都查不到时产生两张单。跨服务时需目标端提供等价的原子保障。</p>\n"
      },
      {
        "title": "一张验收表包含四个窗口",
        "html": "<p>发送前终止，应能在恢复后提交；服务端提交后回包前终止，应能找回同一工单；收到回包但本地状态未落盘时终止，应能补记成功；两个合法授权的参数完全相同时，应能得到两张单。每组记录授权次数、传输尝试次数、服务端工单数与本地结束状态。</p>\n"
      },
      {
        "title": "第三方能力决定恢复路径",
        "html": "<p>有幂等契约时核对键的作用域和保留期；只提供查询时核对索引延迟以及“查无此单”的含义。结果未知期间若无法可靠排除已提交，展示待核对状态和操作号，由人员对账。将自动重试率优化到很高，却增加重复工单，说明指标选错了。</p>\n"
      },
      {
        "title": "用本地 SQLite 重放“建成但没收到回执”",
        "html": "<p>以下示例以数据库主键约束模拟目标端的幂等能力。第二次尝试沿用第一次授权的操作号，返回同一行。用户再次授权时换成 op-2，就得到第二张工单。</p>\n<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>import sqlite3\ndb = sqlite3.connect(&quot;:memory:&quot;)\ndb.execute(&quot;CREATE TABLE tickets(id INTEGER PRIMARY KEY, tenant TEXT, op TEXT, subject TEXT, UNIQUE(tenant, op))&quot;)\ndef create(tenant, op, subject):\n    with db:\n        db.execute(&quot;INSERT INTO tickets(tenant,op,subject) VALUES (?,?,?) ON CONFLICT(tenant,op) DO NOTHING&quot;,\n                   (tenant, op, subject))\n        ticket, old = db.execute(&quot;SELECT id,subject FROM tickets WHERE tenant=? AND op=?&quot;,\n                                 (tenant, op)).fetchone()\n        if old != subject:\n            raise ValueError(&quot;授权参数已变化&quot;)\n        return ticket\ncreate(&quot;A&quot;, &quot;op-1&quot;, &quot;查账&quot;)  # 调用方未保存这次回执\nassert create(&quot;A&quot;, &quot;op-1&quot;, &quot;查账&quot;) == 1\nassert create(&quot;A&quot;, &quot;op-2&quot;, &quot;查账&quot;) == 2</code></pre></div><p><a href=\"https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/\" target=\"_blank\" rel=\"noopener noreferrer\">AWS 关于幂等 API 的设计</a></p>\n"
      }
    ],
    "related": [
      "post-68ab0add-e2d0-4c58-a419-f57516cf581d",
      "post-4f727f09-c396-492a-a24a-0c9841c6c183"
    ]
  },
  {
    "id": "post-4f727f09-c396-492a-a24a-0c9841c6c183",
    "title": "Agent 恢复执行时，昨天的审批还能用吗",
    "desc": "在批准后、执行前调整工具参数或撤销权限，测试检查点恢复时的身份校验、参数绑定和重复执行。",
    "topic": "ai",
    "tags": [
      "人工审批",
      "Agent",
      "状态恢复",
      "工程问题总结",
      "C07"
    ],
    "markdown": "## 审批的对象如何被换掉\n用户昨天批准了“给 A 创建一张工单”，工作流暂停期间模型更新，恢复后重新生成的参数改成商家 B。只检查 approved=true，系统就会用旧批准执行一个新动作。另一种风险是参数没变，但授权人的职位或租户权限已变更。\n## 保存可比较的指纹\n在服务端固定操作类型、租户、目标、参数、版本与有效期，用规范化序列化后的摘要关联审批记录。恢复时取原参数，核对摘要，重新检查当前权限与有效期。审批链更新与动作派发要考虑并发撤销；可在同一事务中将动作转入已授权待派发状态，再于工具侧按业务策略复核。\n## 用四种输入决定动作\n沿用同一参数、权限有效、未过期时可继续；变更目标应重新审批；撤销权限应停止；已完成动作的重复恢复应返回原结果。记录每次判断所用策略版本、授权主体与最终资源。若动作已经对外发生，后到的撤销请求需要明确的补偿流程。\n\n[LangGraph](https://docs.langchain.com/oss/python/langgraph/overview)\n",
    "revision": "4f1c848568ff84487f133591ea7921cf2bc90d729473846780d39c5be3020691",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "审批的对象如何被换掉",
        "html": "<p>用户昨天批准了“给 A 创建一张工单”，工作流暂停期间模型更新，恢复后重新生成的参数改成商家 B。只检查 approved=true，系统就会用旧批准执行一个新动作。另一种风险是参数没变，但授权人的职位或租户权限已变更。</p>\n"
      },
      {
        "title": "保存可比较的指纹",
        "html": "<p>在服务端固定操作类型、租户、目标、参数、版本与有效期，用规范化序列化后的摘要关联审批记录。恢复时取原参数，核对摘要，重新检查当前权限与有效期。审批链更新与动作派发要考虑并发撤销；可在同一事务中将动作转入已授权待派发状态，再于工具侧按业务策略复核。</p>\n"
      },
      {
        "title": "用四种输入决定动作",
        "html": "<p>沿用同一参数、权限有效、未过期时可继续；变更目标应重新审批；撤销权限应停止；已完成动作的重复恢复应返回原结果。记录每次判断所用策略版本、授权主体与最终资源。若动作已经对外发生，后到的撤销请求需要明确的补偿流程。</p>\n<p><a href=\"https://docs.langchain.com/oss/python/langgraph/overview\" target=\"_blank\" rel=\"noopener noreferrer\">LangGraph</a></p>\n"
      }
    ],
    "related": [
      "post-df6f8aea-4f19-49a8-bf09-9c3ec241cbfc",
      "post-8cd7dbc1-d0b7-480a-ac7e-5647935a0b7c"
    ]
  },
  {
    "id": "post-8cd7dbc1-d0b7-480a-ac7e-5647935a0b7c",
    "title": "混合检索增加了延迟，哪些查询值得走重排",
    "desc": "按精确编号、别名、多证据题分层，固定候选深度与语料，比较 BM25、向量、RRF 与重排的证据覆盖率和 p95 延迟。",
    "topic": "ai",
    "tags": [
      "RAG",
      "RRF",
      "重排",
      "工程问题总结",
      "C08"
    ],
    "markdown": "## 原始候选决定重排上限\n设“退款到账时效”需要证据 B。编号题由 BM25 把 B 排第 1，语义题由向量检索把 B 排第 8，第三题两路前 20 都没有 B。在这三组里，重排的机会不同。先查初始候选中金标是否存在，再将召回缺失与排序错误分别计数。\n## 在相同预算下做消融\n固定语料、题集、权限与最终上下文 token。分别跑词项、向量、融合和融合后重排，保存每题的候选 ID 与耗时。按精确编号、业务别名、需要两段证据的题和无答案题分层。多证据题检查所有所需段落是否齐全；无答案题检查系统是否错误地交付貌似相关的段落。\n## 将平均收益还原为调用策略\n若编号能唯一命中已授权且有效的文档版本，可在独立样本上验证直达策略。别名和多证据题则根据失败样本决定是否扩候选、重排或补语料。比较每个策略的任务通过率、每次成功成本与端到端 p95。直接相加各阶段 p95 无法得到用户实际等待的 p95，需用同一次请求的完整耗时。\n\n[Introduction to Information Retrieval](https://nlp.stanford.edu/IR-book/)\n",
    "revision": "4618dffa3b4b47b65bf86325315005e393b36af43b73ab583c6aca3e3c58b64f",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "原始候选决定重排上限",
        "html": "<p>设“退款到账时效”需要证据 B。编号题由 BM25 把 B 排第 1，语义题由向量检索把 B 排第 8，第三题两路前 20 都没有 B。在这三组里，重排的机会不同。先查初始候选中金标是否存在，再将召回缺失与排序错误分别计数。</p>\n"
      },
      {
        "title": "在相同预算下做消融",
        "html": "<p>固定语料、题集、权限与最终上下文 token。分别跑词项、向量、融合和融合后重排，保存每题的候选 ID 与耗时。按精确编号、业务别名、需要两段证据的题和无答案题分层。多证据题检查所有所需段落是否齐全；无答案题检查系统是否错误地交付貌似相关的段落。</p>\n"
      },
      {
        "title": "将平均收益还原为调用策略",
        "html": "<p>若编号能唯一命中已授权且有效的文档版本，可在独立样本上验证直达策略。别名和多证据题则根据失败样本决定是否扩候选、重排或补语料。比较每个策略的任务通过率、每次成功成本与端到端 p95。直接相加各阶段 p95 无法得到用户实际等待的 p95，需用同一次请求的完整耗时。</p>\n<p><a href=\"https://nlp.stanford.edu/IR-book/\" target=\"_blank\" rel=\"noopener noreferrer\">Introduction to Information Retrieval</a></p>\n"
      }
    ],
    "related": [
      "post-c9a4b8a3-8bb7-4cb0-9aed-1d2c5977d60f",
      "post-7f18add9-7c8e-4432-a06e-7bb45b436c61"
    ]
  },
  {
    "id": "post-7f18add9-7c8e-4432-a06e-7bb45b436c61",
    "title": "Agent 新版本多答对了几题，够不够发版",
    "desc": "用同一任务做配对回放，分开统计修好与退化的题，按任务重采样估计不确定性。把错误写操作单独作为上线条件。",
    "topic": "ai",
    "tags": [
      "评估",
      "灰度",
      "Agent",
      "工程问题总结",
      "C09"
    ],
    "markdown": "## 多答对四题的两种解释\n新版本在 100 个配对任务上修好 12 题、弄坏 8 题，净增 4。另一种情形是修好 4 题、其余全相同，净增也为 4。对使用者来说，新增八个退化与没有退化是两种发布决策。保留按任务配对的两份输出和轨迹，审查退化集中在哪类用户。\n## 计算配对差值的波动\n```python\nfrom random import Random\nrng = Random(7)\ndelta = [1]*12 + [-1]*8 + [0]*80\ndraws = sorted(sum(rng.choices(delta,k=100))/100 for _ in range(5000))\nprint(\"净变化\", sum(delta)/len(delta))\nprint(\"示例重采样区间\", draws[125], draws[4874])\n```\n每次抽样的单位是一道独立任务，零差值同样参与。若同一会话产生十个改写，应按会话或意图整组抽样；多次运行同一题不能假装是多个独立用户。区间反映这组题与抽样假设下的不确定性。\n## 把高代价退化移到发布决策表\n一次未经批准的写操作可能比多答对四道常识题更重要。先检查阻断项，然后看分层完成率、成本与延迟。灰度时使用可回退的版本组合并记录曝光，避免线上切换语料造成对比失真。对样本量过小的分组明示数量，再补题确认。\n\n[BEIR 评估论文](https://arxiv.org/abs/2104.08663)\n",
    "revision": "1ab65ac7988040c5e4c2df9286c32ab12c5bbe83a6baf7e7ce3462f4c6015fec",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "多答对四题的两种解释",
        "html": "<p>新版本在 100 个配对任务上修好 12 题、弄坏 8 题，净增 4。另一种情形是修好 4 题、其余全相同，净增也为 4。对使用者来说，新增八个退化与没有退化是两种发布决策。保留按任务配对的两份输出和轨迹，审查退化集中在哪类用户。</p>\n"
      },
      {
        "title": "计算配对差值的波动",
        "html": "<div class=\"code-block\"><div class=\"code-top\">python</div><pre><code>from random import Random\nrng = Random(7)\ndelta = [1]*12 + [-1]*8 + [0]*80\ndraws = sorted(sum(rng.choices(delta,k=100))/100 for _ in range(5000))\nprint(&quot;净变化&quot;, sum(delta)/len(delta))\nprint(&quot;示例重采样区间&quot;, draws[125], draws[4874])</code></pre></div><p>每次抽样的单位是一道独立任务，零差值同样参与。若同一会话产生十个改写，应按会话或意图整组抽样；多次运行同一题不能假装是多个独立用户。区间反映这组题与抽样假设下的不确定性。</p>\n"
      },
      {
        "title": "把高代价退化移到发布决策表",
        "html": "<p>一次未经批准的写操作可能比多答对四道常识题更重要。先检查阻断项，然后看分层完成率、成本与延迟。灰度时使用可回退的版本组合并记录曝光，避免线上切换语料造成对比失真。对样本量过小的分组明示数量，再补题确认。</p>\n<p><a href=\"https://arxiv.org/abs/2104.08663\" target=\"_blank\" rel=\"noopener noreferrer\">BEIR 评估论文</a></p>\n"
      }
    ],
    "related": [
      "post-502892a0-9265-4f88-95f2-827e079493c9",
      "post-323cca5b-7f5e-4a23-b9ce-52213554e8d0"
    ]
  },
  {
    "id": "post-323cca5b-7f5e-4a23-b9ce-52213554e8d0",
    "title": "数据 Agent 凭什么断定成交额下跌是数据迟到",
    "desc": "以日结表、消费位点、指标口径及业务事件为证据。构造业务下降、采集延迟和两者并存三组样本，检验证据不足时能否保留多个解释。",
    "topic": "ai",
    "tags": [
      "数据",
      "工程问题总结",
      "C10"
    ],
    "markdown": "## 日结 90，看板 80，昨天究竟少了多少\n基准日净额 100，目标日日结 90，看板停在 80。若模型只拿“看板落后”就解释全部 20 的下降，它忽略了即使看完日结仍比基准低 10。报告应先说明观测窗口、基准与业务口径，再给出分解。\n## 用反事实检查单一解释\n先以看板已消费的位置为界对日结重算，若两者都是 80，说明共同前缀一致。再列出后到净额 10 的业务事件与入账位置，估算展示延迟的贡献。剩下 10 的日结差异仍要按订单数、客单价与退款拆解；活动结束、流量减少等因果解释还需要独立数据。\n## 约束 Agent 可以写进报告的内容\n给工具加上只读范围与取数时间，让每个数值关联口径、参数、快照与证据 ID。只返回位点却没有金额明细时，结论最多是“存在滞后迹象”。用纯业务下降、单纯延迟、两者并存三种测试夹具验收，额外加入无权限与缺失日结两种请求。交付报告分别列出已核实差额、仍未解释部分和下一条最有区分度的查询。\n\n[dbt](https://docs.getdbt.com/docs)\n",
    "revision": "734927809da53fa47d8030bc6e9d4149788b7bfd02d70d0001714a059f452602",
    "authored": true,
    "level": "工程案例",
    "date": "2026-12-10",
    "updated": "2026-12-10T12:35:45.679Z",
    "sections": [
      {
        "title": "日结 90，看板 80，昨天究竟少了多少",
        "html": "<p>基准日净额 100，目标日日结 90，看板停在 80。若模型只拿“看板落后”就解释全部 20 的下降，它忽略了即使看完日结仍比基准低 10。报告应先说明观测窗口、基准与业务口径，再给出分解。</p>\n"
      },
      {
        "title": "用反事实检查单一解释",
        "html": "<p>先以看板已消费的位置为界对日结重算，若两者都是 80，说明共同前缀一致。再列出后到净额 10 的业务事件与入账位置，估算展示延迟的贡献。剩下 10 的日结差异仍要按订单数、客单价与退款拆解；活动结束、流量减少等因果解释还需要独立数据。</p>\n"
      },
      {
        "title": "约束 Agent 可以写进报告的内容",
        "html": "<p>给工具加上只读范围与取数时间，让每个数值关联口径、参数、快照与证据 ID。只返回位点却没有金额明细时，结论最多是“存在滞后迹象”。用纯业务下降、单纯延迟、两者并存三种测试夹具验收，额外加入无权限与缺失日结两种请求。交付报告分别列出已核实差额、仍未解释部分和下一条最有区分度的查询。</p>\n<p><a href=\"https://docs.getdbt.com/docs\" target=\"_blank\" rel=\"noopener noreferrer\">dbt</a></p>\n"
      }
    ],
    "related": [
      "post-07fb6a6d-bf98-41e5-a776-6828548f1419",
      "post-7f18add9-7c8e-4432-a06e-7bb45b436c61"
    ]
  }
];
window.POSTS.push(...window.AUTHORED_POSTS);
