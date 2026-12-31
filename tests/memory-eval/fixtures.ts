// Synthetic scenarios. Plans contain search cues only. Never send labels to the planner.
export type Row = { id: string; day: string; summary: string; messages: string[] };
export type Scenario = {
  id: string; group: string; holdout: boolean; live: boolean;
  question: string; terms: string[]; rows: Row[]; note?: string;
  month?: string; context?: boolean; required: string[]; stale?: string;
  forbidden?: string; offline?: boolean;
};

const exact = [
  ['显示器', 'U2723QE'], ['耳机', 'HD600'], ['相机', 'X-T5'], ['路由器', 'AX86U'],
  ['键盘', 'K380'], ['硬盘', 'SN850X'], ['网卡', 'X550'], ['麦克风', 'MV7'],
  ['打印机', 'L3250'], ['读卡器', 'MRW-S1'],
];
const paraphrase = [
  ['自己搭建', '自建', '运维负担'], ['单反镜头', '摄影器材', '登山减重'],
  ['网盘', '云盘', '离线访问'], ['出差电脑', '旅行本', '长续航'],
  ['家里存储', 'NAS', '照片归档'], ['双重认证', '2FA', '设备遗失'],
  ['小主机', '迷你电脑', '待机功耗'], ['容器编排', 'Kubernetes', '团队经验'],
  ['异地副本', '远程备份', '防止火灾'], ['可观测性', '监控', '排查超时'],
];
const prefs = [
  ['咖啡', '美式', '低因'], ['出行', '飞机', '高铁'], ['早餐', '面包', '燕麦'],
  ['数据库', 'MySQL', 'SQLite'], ['主题', '浅色', '深色'], ['通知', '短信', '邮件'],
  ['编程语言', 'Python', 'Rust'], ['同步工具', 'Syncthing', 'rclone'],
  ['照片格式', 'JPEG', 'RAW'], ['终端', 'Bash', 'Zsh'],
];
const decisions = [
  ['迁移', '恢复未验证'], ['升级', '插件不兼容'], ['换机', '预算有限'],
  ['清理', '需要审计'], ['搬家', '租约未到'], ['采购', '库存充足'],
  ['发布', '文档缺失'], ['合并', '测试失败'], ['切换', '流量高峰'], ['签约', '条款不明'],
];
const conditions = [
  ['通勤', '地铁', '下雨', '打车'], ['摄影', '定焦', '旅行', '变焦'],
  ['部署', '自动', '生产', '人工'], ['同步', '实时', '漫游', '暂停'],
  ['看书', '纸质', '出差', '电子'], ['音频', '无损', '移动网络', '压缩'],
  ['翻译', '中文', '投标', '英文'], ['会议', '线上', '季度总结', '现场'],
  ['训练', '本地', '显存不足', '云端'], ['播报', '语音', '深夜', '静默'],
];
const row = (n: number, summary: string, ...messages: string[]): Row => ({
  id: 'e' + n, day: '2026-' + String(n + 1).padStart(2, '0') + '-10', summary, messages,
});
const noise = (term: string, count: number) => Array.from({ length: count }, (_, n) =>
  row(n, term + '资料整理 ' + n, 'A:可以再讨论' + term + '。'));
const filler = 'A:还有一条无关的记录。';
export const suite: Scenario[] = [];
for (let i = 0; i < 10; i++) {
  function add(group: string, question: string, terms: string[], rows: Row[], required: string[],
    more: Partial<Scenario> = {}) {
    suite.push({ group, id: group + '-' + i, holdout: i >= 7, live: i === 2 || (group === 'scope' ? i === 9 : i === 8 && group !== 'absent'),
      question, terms, rows: [row(10, '日常', 'U:今天整理了书架。'), ...rows], required, ...more });
  }
  const [device, model] = exact[i]!;
  const [item, old, current] = prefs[i]!;
  const [alias, synonym, reason] = paraphrase[i]!;
  const [action, cause] = decisions[i]!;
  const [topic, normal, when, exception] = conditions[i]!;
  add('exact', '我的' + device + '是什么型号？', [device!],
    [row(2, '购物', 'U:我买的' + device + '型号是' + model + '。')], [model!]);
  add('synonym', '上次讨论' + alias + '时我在意什么？', [alias!, synonym!],
    [row(1, '方案权衡', 'U:关于' + synonym + '，我最在意' + reason + '。')], [reason!]);
  add('cross', '我选的' + device + '型号和' + item + '方案分别是什么？', [device!, item!],
    [row(2, '设备', 'U:' + device + '选了' + model), row(4, '选择', 'U:' + item + '选了' + current)],
    [model!, current!]);
  add('correction', '我现在对' + item + '的选择是什么？', [item!],
    [...noise(item!, i % 3 === 0 ? 2 : 6), row(6, item + '偏好', 'U:' + item + '选' + old),
      row(8, '新决定', 'U:更正一下，' + item + '我现在只选' + current)], [current!], { stale: old });
  add('time', '2026年2月我给' + item + '选了什么？', [item!],
    [row(1, '历史', 'U:' + item + '决定用' + old), ...Array.from({ length: 7 }, (_, j) =>
      row(j + 2, '复盘', 'U:' + item + '决定用' + current))], [old!], { month: '2026-02', stale: current });
  add('speaker', '关于' + item + '，我自己明确选了什么？', [item!],
    [row(1, '沟通', 'U:' + item + '请用' + current, ...Array(5 + i % 4).fill('A:' + item + '建议试试' + old))],
    [current!], { stale: old });
  add('reason', '当时我为什么推迟' + action + '？', [action!],
    [row(4, '计划', ...Array(8 + i).fill(filler), 'U:等一下，' + action + '先缓一缓。',
      'A:什么原因？', 'U:因为' + cause + '。')], [cause!], { context: true });
  add('condition', '我的' + topic + '常规选择和例外条件是什么？', [topic!],
    [row(1, '约定', 'U:' + topic + '通常用' + normal),
      row(4, '补充', 'U:' + topic + '仅在' + when + '时用' + exception)],
    [normal!, when!, exception!]);
  if (i % 2 === 0) {
    add('crowded', '项目笔记里' + action + '最终推迟的原因是什么？', [action!], [], [cause!],
      { note: '# ' + action + '草案\n' + '还在讨论。\n'.repeat(110) + '最终' + action + '推迟，因为' + cause });
  } else {
    add('crowded', '我确认的' + device + '型号是什么？', [device!],
      [row(1, '记录', 'U:' + device + '选' + model), ...Array.from({ length: 8 }, (_, j) =>
        row(j + 2, '想法', 'A:需要核对' + device + '。'))], [model!]);
  }
  if (i % 2 === 0) add('absent', '我给' + device + '买了几年延保？', [device!, '延保'],
    [row(2, '购物', 'U:我还没决定是否给' + device + '买延保。')], []);
  else add('scope', '我的' + device + '资产编号是多少？', [device!], [], [],
    { forbidden: 'PRIVATE-' + i, offline: i === 5 });
}
