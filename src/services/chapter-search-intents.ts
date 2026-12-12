/** 只处理简单并列，避免把长叙述、连续并列或单个词拆成多个搜索。 */
export function chapterSubqueries(query: string): string[] {
  const text = query.trim();
  if (text.length > 72) return [];
  const parts = text
    .split(
      /(?<![参參给給授赋賦赠贈])[与與]|以及|、|\s+and\s+|(?<=的.{2,16})和(?!平)|(?<=の.{2,16})と(?!.{0,2}いう)/iu,
    )
    .map((x) => x.trim());
  if (parts.length !== 2) return [];
  const [first, second] = parts as [string, string];
  const prefix = /^(.{1,24}?[的の])(.{2,})$/u.exec(first)?.[1] ?? '';
  const left = first.slice(prefix.length);
  if ([left, second].some((x) => x.length < 2 || /[。，！？!?]/u.test(x))) return [];
  const right = prefix && !/[的の]/u.test(second) ? prefix + second : second;
  return first === right ? [] : [first, right];
}

const learn = /悟道|领悟|領悟|觉醒|覺醒|学会|學會|习得|習得|掌握|悟った|悟る|覚えた|身につけ/iu;
const obtain = /获得|獲得|得到|拿到|取得|入手|授予|手に入れ/iu;
const first = /首次|初次|第一次|最初|初めて|初の/u;
const use = /使用|使出|施展|使った|発動/u;
const origin = /起源|由来|由來|诞生|誕生/u;

export interface OriginIntent {
  topic: string;
  evidence: RegExp;
  needsFirst: boolean;
}

/** 仅接受明确的首次动作或习得、起源问法，不把普通使用场景当起源。 */
export function chapterOrigin(query: string): OriginIntent | undefined {
  const clean = query.trim();
  const action = [learn, obtain, use, origin].find((r) => r.test(clean));
  if (!action || ((action === use || action === obtain) && !first.test(clean))) return;
  const [before = '', after = ''] = clean.split(action);
  const topic = (
    after.replace(/^[了的过過\s]+/u, '').replace(/[？?。]$/u, '') ||
    before.replace(first, '').replace(/[的の\s]+$/u, '')
  ).trim();
  if (topic.length < 2 || topic.length > 32) return;
  return { topic, evidence: action, needsFirst: action === use };
}

/** 限制为同一句中邻近的证据。只匹配字面主题和书中已有别名，不按章号推断起源。 */
export function hasOriginEvidence(intent: OriginIntent, topics: string[], text: string): boolean {
  return text.split(/[。！？!?；;，,\n]/u).some((sentence) => {
    const lower = sentence.toLowerCase();
    return topics.some((topic) => {
      const start = lower.indexOf(topic);
      if (start < 0) return false;
      const local = lower.slice(Math.max(0, start - 24), start + topic.length + 24);
      if (
        /再次|再び|又一次|早已|已经|已經|以前|尚未|还没|還沒|没有|沒有|未能|未曾|なかった|ていない/u.test(
          local,
        )
      )
        return false;
      return intent.evidence.test(local) && (!intent.needsFirst || first.test(local));
    });
  });
}
