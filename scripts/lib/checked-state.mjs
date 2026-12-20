// checkedAt(마지막 수집 확인 시각) 갱신 규칙.
//
// updatedAt은 내용이 실제로 바뀐 시각으로 유지하고, checkedAt은 수집이
// 성공했음을 뜻한다. 무변동 실행마다 저장하면 watcher-state 커밋이
// 실행 횟수만큼 늘어나므로, 날짜(KST)가 바뀐 경우에만 갱신해
// 커밋을 하루 1회로 제한한다. Keepodd 신선도 판정은 날짜 단위라
// 이 주기로 충분하다.

// 기본값을 두지 않는다: checkedAt이 없는 구 상태(undefined)를 오늘로
// 오인하면 갱신이 영원히 일어나지 않는다.
export function kstDayString(value) {
  const stamp = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(stamp)) return '';
  return new Date(stamp + 9 * 3_600_000).toISOString().slice(0, 10);
}

// 이전 checkedAt이 없거나(구 상태) 오늘(KST)과 다른 날짜면 갱신이 필요하다.
export function checkedAtNeedsRefresh(previousCheckedAt, now = new Date()) {
  const previousDay = kstDayString(previousCheckedAt);
  const today = kstDayString(now);
  return Boolean(today) && previousDay !== today;
}
