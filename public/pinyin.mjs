const collator = new Intl.Collator('zh-Hans-CN');

// Mandarin syllable start characters ordered by ICU zh-Hans-CN pinyin collation.
// Each pair is [syllable, lowest-collation Han character for that syllable].
const SYLLABLES = [
  ['a', '吖'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '熬'],
  ['ba', '八'], ['bai', '掰'], ['ban', '班'], ['bang', '邦'], ['bao', '包'],
  ['bei', '杯'], ['ben', '奔'], ['beng', '崩'], ['bi', '逼'], ['bian', '边'],
  ['biao', '标'], ['bie', '憋'], ['bin', '宾'], ['bing', '冰'], ['bo', '波'], ['bu', '逋'],
  ['ca', '擦'], ['cai', '猜'], ['can', '餐'], ['cang', '仓'], ['cao', '操'],
  ['ce', '册'], ['cen', '参'], ['ceng', '曾'], ['cha', '叉'], ['chai', '拆'],
  ['chan', '搀'], ['chang', '昌'], ['chao', '抄'], ['che', '车'], ['chen', '尘'],
  ['cheng', '称'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'], ['chu', '出'],
  ['chua', '歘'], ['chuai', '揣'], ['chuan', '川'], ['chuang', '窗'], ['chui', '吹'],
  ['chun', '春'], ['chuo', '戳'], ['ci', '疵'], ['cong', '聪'], ['cou', '凑'],
  ['cu', '粗'], ['cuan', '蹿'], ['cui', '崔'], ['cun', '村'], ['cuo', '搓'],
  ['da', '搭'], ['dai', '呆'], ['dan', '丹'], ['dang', '当'], ['dao', '刀'],
  ['de', '德'], ['dei', '得'], ['den', '扥'], ['deng', '登'], ['di', '低'],
  ['dia', '嗲'], ['dian', '颠'], ['diao', '刁'], ['die', '爹'], ['ding', '丁'],
  ['diu', '丢'], ['dong', '东'], ['dou', '都'], ['du', '嘟'], ['duan', '端'],
  ['dui', '堆'], ['dun', '吨'], ['duo', '多'],
  ['e', '婀'], ['ei', '诶'], ['en', '恩'], ['eng', '鞥'], ['er', '儿'],
  ['fa', '发'], ['fan', '帆'], ['fang', '方'], ['fei', '飞'], ['fen', '分'],
  ['feng', '丰'], ['fo', '佛'], ['fou', '缶'], ['fu', '夫'],
  ['ga', '嘎'], ['gai', '该'], ['gan', '干'], ['gang', '刚'], ['gao', '高'],
  ['ge', '哥'], ['gei', '给'], ['gen', '根'], ['geng', '更'], ['gong', '工'],
  ['gou', '勾'], ['gu', '估'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'],
  ['guang', '光'], ['gui', '归'], ['gun', '滚'], ['guo', '呙'],
  ['ha', '哈'], ['hai', '咳'], ['han', '酣'], ['hang', '夯'], ['hao', '蒿'],
  ['he', '喝'], ['hei', '黑'], ['hen', '痕'], ['heng', '哼'], ['hong', '轰'],
  ['hou', '侯'], ['hu', '呼'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'],
  ['huang', '荒'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'],
  ['ji', '几'], ['jia', '加'], ['jian', '奸'], ['jiang', '江'], ['jiao', '交'],
  ['jie', '阶'], ['jin', '斤'], ['jing', '京'], ['jiong', '扃'], ['jiu', '纠'],
  ['ju', '居'], ['juan', '捐'], ['jue', '撅'], ['jun', '军'],
  ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '考'],
  ['ke', '科'], ['ken', '肯'], ['keng', '坑'], ['kong', '空'], ['kou', '抠'],
  ['ku', '枯'], ['kua', '夸'], ['kuai', '快'], ['kuan', '宽'], ['kuang', '筐'],
  ['kui', '亏'], ['kun', '昆'], ['kuo', '扩'],
  ['la', '拉'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'],
  ['le', '乐'], ['lei', '勒'], ['leng', '棱'], ['li', '哩'], ['lia', '俩'],
  ['lian', '连'], ['liang', '良'], ['liao', '撩'], ['lie', '列'], ['lin', '邻'],
  ['ling', '伶'], ['liu', '溜'], ['lo', '咯'], ['long', '龙'], ['lou', '搂'],
  ['lu', '撸'], ['lv', '驴'], ['luan', '孪'], ['lue', '略'], ['lun', '抡'], ['luo', '罗'],
  ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'],
  ['me', '么'], ['mei', '眉'], ['men', '门'], ['meng', '蒙'], ['mi', '咪'],
  ['mian', '眠'], ['miao', '喵'], ['mie', '咩'], ['min', '民'], ['ming', '明'],
  ['miu', '谬'], ['mo', '摸'], ['mou', '谋'], ['mu', '模'],
  ['na', '拿'], ['nai', '乃'], ['nan', '男'], ['nang', '囊'], ['nao', '挠'],
  ['ne', '呢'], ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'],
  ['nian', '拈'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'],
  ['ning', '宁'], ['niu', '牛'], ['nong', '农'], ['nou', '耨'], ['nu', '奴'],
  ['nv', '女'], ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'],
  ['o', '哦'], ['ou', '欧'],
  ['pa', '趴'], ['pai', '拍'], ['pan', '攀'], ['pang', '乓'], ['pao', '抛'],
  ['pei', '胚'], ['pen', '喷'], ['peng', '烹'], ['pi', '批'], ['pian', '偏'],
  ['piao', '飘'], ['pie', '撇'], ['pin', '拼'], ['ping', '乒'], ['po', '坡'],
  ['pou', '剖'], ['pu', '扑'],
  ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '枪'], ['qiao', '敲'],
  ['qie', '切'], ['qin', '亲'], ['qing', '青'], ['qiong', '穷'], ['qiu', '丘'],
  ['qu', '区'], ['quan', '圈'], ['que', '缺'], ['qun', '群'],
  ['ran', '然'], ['rang', '瓤'], ['rao', '饶'], ['re', '惹'], ['ren', '人'],
  ['reng', '扔'], ['ri', '日'], ['rong', '容'], ['rou', '柔'], ['ru', '如'],
  ['ruan', '软'], ['rui', '蕊'], ['run', '闰'], ['ruo', '若'],
  ['sa', '撒'], ['sai', '塞'], ['san', '三'], ['sang', '桑'], ['sao', '骚'],
  ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'],
  ['shan', '山'], ['shang', '商'], ['shao', '烧'], ['she', '奢'], ['shei', '谁'],
  ['shen', '申'], ['sheng', '升'], ['shi', '尸'], ['shou', '收'], ['shu', '书'],
  ['shua', '刷'], ['shuai', '衰'], ['shuan', '栓'], ['shuang', '双'], ['shui', '水'],
  ['shun', '顺'], ['shuo', '说'], ['si', '丝'], ['song', '松'], ['sou', '搜'],
  ['su', '苏'], ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '缩'],
  ['ta', '他'], ['tai', '胎'], ['tan', '坍'], ['tang', '汤'], ['tao', '涛'],
  ['te', '特'], ['teng', '疼'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'],
  ['tie', '贴'], ['ting', '厅'], ['tong', '通'], ['tou', '偷'], ['tu', '突'],
  ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '托'],
  ['wa', '挖'], ['wai', '歪'], ['wan', '弯'], ['wang', '汪'], ['wei', '危'],
  ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'],
  ['xi', '西'], ['xia', '虾'], ['xian', '先'], ['xiang', '乡'], ['xiao', '枭'],
  ['xie', '歇'], ['xin', '心'], ['xing', '兴'], ['xiong', '兄'], ['xiu', '休'],
  ['xu', '吁'], ['xuan', '宣'], ['xue', '削'], ['xun', '勋'],
  ['ya', '压'], ['yan', '烟'], ['yang', '央'], ['yao', '妖'], ['ye', '耶'],
  ['yi', '一'], ['yin', '因'], ['ying', '应'], ['yo', '哟'], ['yong', '拥'],
  ['you', '优'], ['yu', '迂'], ['yuan', '渊'], ['yue', '约'], ['yun', '晕'],
  ['za', '扎'], ['zai', '灾'], ['zan', '簪'], ['zang', '脏'], ['zao', '遭'],
  ['ze', '责'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '渣'],
  ['zhai', '斋'], ['zhan', '占'], ['zhang', '张'], ['zhao', '招'], ['zhe', '遮'],
  ['zhei', '这'], ['zhen', '真'], ['zheng', '正'], ['zhi', '之'], ['zhong', '中'],
  ['zhou', '州'], ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'],
  ['zhuang', '装'], ['zhui', '追'], ['zhun', '准'], ['zhuo', '桌'], ['zi', '资'],
  ['zong', '宗'], ['zou', '邹'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'],
  ['zun', '尊'], ['zuo', '作']
].filter((entry, index, list) => index === 0 || collator.compare(entry[1], list[index - 1][1]) > 0);

// Common Chinese surname polyphone overrides (used when the character is at position 0).
const SURNAME_OVERRIDES = {
  曾: 'zeng', 单: 'shan', 解: 'xie', 查: 'zha', 仇: 'qiu',
  区: 'ou', 朴: 'piao', 任: 'ren', 沈: 'shen', 俞: 'yu',
  乐: 'yue', 覃: 'qin', 缪: 'miao', 种: 'chong', 盖: 'ge',
  柏: 'bai', 葛: 'ge', 折: 'she', 繁: 'po', 冼: 'xian',
  纪: 'ji', 宁: 'ning', 臧: 'zang', 尉: 'yu', 贾: 'jia',
  秘: 'bi', 仇: 'qiu', 陆: 'lu', 叶: 'ye', 靳: 'jin'
};

const HAN_RE = /[\u3400-\u9fff]/;

function charPinyin(ch, isFirst) {
  if (!HAN_RE.test(ch)) return ch.toLowerCase();
  if (isFirst && Object.hasOwn(SURNAME_OVERRIDES, ch)) return SURNAME_OVERRIDES[ch];
  if (collator.compare(ch, SYLLABLES[0][1]) < 0) return '';
  let lo = 0;
  let hi = SYLLABLES.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (collator.compare(ch, SYLLABLES[mid][1]) >= 0) lo = mid;
    else hi = mid - 1;
  }
  return SYLLABLES[lo][0];
}

export function pinyinSearchText(name) {
  const text = String(name ?? '').trim();
  if (!text) return '';
  const syllables = [];
  let isFirst = true;
  for (const ch of text) {
    if (HAN_RE.test(ch)) {
      const py = charPinyin(ch, isFirst);
      if (py) syllables.push(py);
      isFirst = false;
    } else if (/[a-z0-9]/i.test(ch)) {
      syllables.push(ch.toLowerCase());
      isFirst = false;
    }
  }
  if (!syllables.length) return '';
  const full = syllables.join('');
  const initials = syllables.map(part => part[0]).join('');
  return full === initials ? full : `${full} ${initials}`;
}
