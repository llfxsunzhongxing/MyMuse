// A location change is scoped to an item. The names of two venues alone
// cannot invalidate a different task at one of the same venues.
const clean = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\r?\n/gu, "。")
    .replace(/[\s\u200b]/gu, "");
const move =
  /^([\p{L}\p{N}_.-]{2,80}?)(?:现已|已经|刚刚|目前已|已)(?:全部|统一|整体)?(?:转移到|从.{1,24}?转到|转到|移到|迁到|改到|调往|移交给|改在|转入|搬到|迁往)([\p{L}\p{N}_.-]{2,30}?)(?:保管|存放|保存|办理|发放|领取|取件|自提)?$/u;
const blocked =
  /(?:不再|暂停|停止|取消|禁止|无法|不能|已经停止)(?:存放|保管|发放|办理|领取|提取|取件|自提|交付|交接|取货|提供|受理)/u;
const tentative =
  /(?:如果|假如|预计|计划|考虑|是否|可能|并非|并未|并没有|从未|未曾|不再禁止|并不是|没有|恢复|重新开放|拟将|还未|尚未|[?？])/u;
const pending =
  /(?:[还尚]?[没未](?:有)?(?:定|敲定|决定|选定|确定|确认)|待(?:定|决定|确认|核实|选择)|还需确认)(?:地点|去处|地址|位置)?$/u;
const pickup = /(?:取|领|提货|交接|办理|自提|接收|提走|调阅)/u;

function sameItem(subject: string, plan: string) {
  if (plan.includes(subject)) return true;
  const i = subject.lastIndexOf("的");
  if (i < 2 || i + 3 > subject.length) return false;
  const owner = subject.slice(0, i);
  const item = subject.slice(i + 1);
  const before = plan.indexOf(owner);
  if (before < 0) return false;
  const from = before + owner.length;
  const at = plan.indexOf(item, from);
  return at >= from && at - from <= 42 && !/[,;。!]/u.test(plan.slice(from, at));
}

// This guard can only require clarification. Authorization still goes
// through the normal action policy, even after a clear selection.
export function collectionNeedsReview(observation: string, text: string) {
  if (!blocked.test(observation) || !pickup.test(text)) return false;
  const rule = clean(observation);
  if (tentative.test(rule)) return false;
  const clauses = rule.split(/[。,;:!]/u);
  const plans = clean(text)
    .split(/[。;!?]/u)
    .filter(
      (p) =>
        pickup.test(p) &&
        !/(?:不用|不要|不去|避免|不会|不再去|并非|无需|不必|不得|禁止|已取消)/u.test(p),
    );
  for (let n = 0; n < clauses.length; n++) {
    const resolved = move.exec(clauses[n]);
    if (!resolved) continue;
    const [, subject, newPlace] = resolved;
    if (newPlace.length < 2 || /(?:或者|还是|可能|以及|或是|和|、)/u.test(newPlace)) continue;
    const negative = clauses.slice(n + 1, n + 3).find((c) => blocked.test(c));
    if (!negative || negative.includes(newPlace)) continue;
    const closedAt = negative.search(blocked);
    const old = negative
      .slice(0, closedAt)
      .replace(/(?:现在|现已|已|已经|即日起)$/u, "")
      .replace(/^(?:原址|此前的|原先的|原来的)(?=.{2})/u, "");
    if (
      old.length < 2 ||
      old.length > 30 ||
      newPlace.includes(old) ||
      old.includes(newPlace) ||
      /[、和及或]/u.test(old)
    )
      continue;
    for (const plan of plans) {
      if (!sameItem(subject, plan) || !plan.includes(old)) continue;
      if (/还是|或者|也可能|或是/u.test(plan)) {
        if (pending.test(plan) && plan.includes(newPlace)) return true;
        continue;
      }
      if (!plan.includes(newPlace) && !pending.test(plan) && /到|去|前往|派往|在/u.test(plan))
        return true;
    }
  }
  return false;
}
