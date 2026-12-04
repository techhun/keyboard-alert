# SWAGKEYS 3시간 연속 degraded 채팅 알림 — 1단계

- 상태: 격리 구현·검증 완료, ChatGPT P1 반례 6건 보완(2026-12-04). 운영 스케줄(`scheduled-actions/⌨️-스웨그키-공제·입고-모니터링`)에는 아직 적용하지 않음.
- 기준: `main e587342` (PR #46) 위 브랜치 `feat/swagkeys-degraded-chat-alert`
- 범위: 3시간 연속 degraded 채팅 알림 + 알림 대기/전달 완료 마커 분리. **영속 feed(2단계)는 범위 밖.**

## 왜 필요한가

Slow 워크플로는 10분마다 SWAGKEYS 원본 4곳을 읽고, 일부가 실패하면 저장된 검증 데이터로 계속 돈다.
이때 워크플로는 success로 끝나고, `system-health-slow.json`의 `sources.swagkeys.mode`만 `degraded`가 된다.
`swagkeys`는 사용자 선택(2026-11-15, 오류는 피클 채팅으로만)에 따라 `PICKLE_REPORTED_SOURCES`로
디스코드 시스템 알림에서 제외돼 있어, 2026-11-26~29에는 하루 ~10회 fallback에 들어가고도
디스코드·채팅 어디에도 알림이 없었다.

## 판정 규칙 (`scripts/lib/swagkeys-degraded-alert.mjs`)

입력: `system-health-slow.json`(swagkeys 항목), 최근 Slow 실행 목록/상세, 그 실행의 SWAGKEYS 단계 로그,
수집 시점 snapshot(`snapshot.json`), `state/degraded-alert.json` 마커.

| 조건 | 결과 |
| --- | --- |
| Slow 실행 조회 실패 / 완료 실행 없음 / 상세 없음 | `hold` (run-lookup-failed 등) |
| 최신 완료 Slow 실행이 45분 초과 / 실패 / SWAGKEYS 단계 없음·비성공 / 로그 없음 | `hold` |
| snapshot의 runId가 판정한 실행과 다름 / snapshot에 runId·healthRef 없음 | `hold` (run-snapshot-mismatch / health-ref-missing) |
| 마커 파일이 잘렸거나 스키마가 깨짐 | `hold` (marker-corrupt) — 파일을 덮어쓰지 않음 |
| 다른 실행이 마커 lock을 잡고 있음 | `hold` (marker-locked) |
| 로그에 하드 실패 또는 health `status=fail`/`consecutiveFailures>0` | `hold` (swagkeys-hard-fail) |
| health 항목이 비었거나 상태값/시각이 잘못됨 | `hold` (health-schema-invalid) |
| 로그의 fallback 원본과 health `fallbackSources`가 교집합 없음 | `hold` (fallback-source-mismatch) |
| 로그에 fallback 흔적 + health `mode=degraded` | episode 진행: `degradedSince` 3시간 이상이면 `alert`(pending 기록) |
| 로그에 fallback 흔적 + health 정상 | `hold` (state-lag, 상태 파일 push 지연) |
| 로그 fallback 없음 + health `mode=degraded` | `hold` (state-log-mismatch) |
| 로그가 공지·진행현황 모두 fresh(`explicitFresh`) + fallback 흔적 0 + health 정상 | episode 종료: 알림을 보낸 적 있으면 `recover`, 없으면 조용히 닫음 |
| 그 외(로그에 SWAGKEYS 줄이 없음·원인 불명 fallback) | `hold` (swag-log-inconclusive) |

추가 규칙

- **`system-health-slow.json`의 `updatedAt`은 읽지 않는다.** 이 값은 상태가 바뀔 때만 갱신되어
  정상/지속 degraded가 오래 지속되면 하루 이상 낡을 수 있다(실측: 2026-12-03 파일이 12-03T10:20Z에서 멈춰
  있었지만 Slow는 정상). updatedAt으로 45분 신선도를 재면 3시간 알림이 영구 누락된다.
- **연속 시계는 `degradedSince`(PR #40이 부분 복구에도 유지)** 를 쓴다. 부분 복구로 fallback 원본이 줄어도
  경고 시계가 뒤로 밀리지 않는다. 미래·잘못된 값이면 `hold`.
- **로그 fallback은 4개 원본 모두에서 읽는다.** `SWAGKEYS announcement`(roadmap), `SWAGKEYS status rows`(status),
  `SWAGKEYS 예약판매 품목 현황`·`SWAGKEYS 일반 품목 입고 현황`의 `unavailable; reusing … stored rows`(reservations/instock),
  `roadmap and status table are both using bounded stored fallback`. schedule 원본 fallback을 놓치면
  구조만 정상인 로그를 복구로 오판한다.
- **pending(보낼 대기)과 delivered(보냄) 분리 + intent/lease.** `check` 단계는 `pendingAlert`/`pendingRecovery`만
  쓰고, 카드 전달이 끝난 실행만 `mark --kind alert|recover --intent <intentId>`로 완료를 기록한다.
    - pending에는 `intentId`(episode|kind|attempt)와 `leaseUntil`(10분)이 붙는다. lease 동안의 재평가는
      `delivery-in-flight`로 카드를 열지 않고 attempts도 올리지 않는다(전달 전 동시 실행 중복 방지).
    - `mark`는 해당 종류의 pending이 있을 때만, 넘긴 intent가 현재 pending과 같을 때만 기록한다
      (`no-pending-intent`/`intent-mismatch`).
    - 전달 실패·실행 중단 → 다음 시간 `retry-alert`/`retry-recover`로 다시 연다(최대 6회).
    - 6회를 소진하면 `escalate`(type `delivery-failed`) 운영자 카드를 episode당 1회 열고, 그 뒤에는 조용히 멈춘다.
    - 같은 episode에서 이미 전달했으면 `already-delivered`로 중복을 막는다.
- **복구 시 아직 전달되지 못한 알림**은 `recovered-before-alert`로 버리지 않는다. 3시간을 넘겨 알림이
  예정됐던 episode라면 `recover` 카드에 `undeliveredAlert=true`를 실어 보내고, 닫을 때 `closedReason=alert-undelivered`를 남긴다.
  3시간을 못 채운 episode만 조용히 닫는다(`abandonedAt`).
- 마커는 닫힌 이력만 최근 30개로 줄인다. **열린/pending episode는 상한을 넘어도 지우지 않고** `overflow`에 기록한다.

## 파일

| 경로 | 역할 |
| --- | --- |
| `scripts/lib/swagkeys-degraded-alert.mjs` | 순수 판정 로직 + 마커 스키마 검사/정규화/원자 저장/lock |
| `scripts/swagkeys-degraded-alert.mjs` | CLI: `check`(알림 필요 시 exit 0 + `SWAGKEYS_DEGRADED_ALERT_JSON=`), `mark`, `status` |
| `tests/swagkeys-degraded-alert.test.mjs` | 단위·시나리오 42건(P1 반례 회귀 포함) |
| `.github/workflows/geonworks-tests.yml` | 신규 3경로를 CI path filter에 추가 |

`scheduled-actions/…/check.sh`(제안본은 격리 경로 `proposed-scheduled-action/check.sh`)

1. 실행마다 `state/.degraded-evidence/run-<UTC>-<pid>/`를 새로 만들어 증거를 모은다(이전 증거는 삭제).
2. `git -C <repo> fetch origin watcher-state` 후에만 `system-health-slow.json`을 읽는다. **fetch가 실패하면
   캐시된 ref를 쓰지 않는다**(판정 hold).
3. `gh run list -w keyboard-alert-slow.yml -L 5` → 최신 완료 실행의 `--json …jobs`와 `--log`(SWAGKEYS 줄만)을 받고,
   `snapshot.json`(runId·runUpdatedAt·healthRef)에 묶는다.
4. 증거 수집(python)이 실패하면 `lookupError`로 기록해 판정을 hold로 만든다(조용히 넘기지 않음).
5. CLI `check` → exit 0이면 한 줄을 출력하고, **변동 수집도 그대로 실행**한다(카드와 변동 보고가 같은 실행에서 나갈 수 있다).
6. 그 외에는 기존 변동 수집 절차를 그대로 실행한다(코드 동일, `KEYBOARD_ALERT_REPO`만 환경변수화).
7. 알림 모듈이 없으면 1단계를 조용히 건너뛰고 기존 수집만 한다(배포 순서 안전).

`action.md`(제안본)

- `SWAGKEYS_DEGRADED_ALERT_JSON`이 있으면 degraded/복구/전달실패 카드를 **먼저** 보내고, 보낸 뒤에
  `node …/swagkeys-degraded-alert.mjs mark --episode <key> --kind alert|recover --intent <intentId> --marker <markerPath>`
  로 완료를 기록한다. `escalate` 카드는 `mark`를 부르지 않는다(자동 재시도 중단 상태).
- 변동 요약이 같이 왔으면 카드 뒤에 변동 보고도 한다. 둘 다 없으면 `[silent]`.

## 검증 결과 (2026-12-04, 격리 `work/keyboard-alert-stage1`)

| 검증 | 결과 |
| --- | --- |
| `node --test tests/*.test.mjs` | 236/236 PASS (기존 194 + 1단계 42) |
| 1단계 테스트 | 42/42 PASS — 기존 27 + P1 회귀 15(손상 마커 hold·mark intent·미전달 복구·open pending 보존·schedule fallback·빈 health·lease·snapshot·lock·원자 저장) |
| `check.sh` 통합(스텁 gh/git, 제안본) | 10/10 시나리오 PASS (알림+수집 동시 / 전달 후 중복 없음 / gh 실패 hold+수집 / 정상 / 모듈 없음 / fetch 실패 hold / 손상 마커 hold / escalate 1회 / lease 중복 방지 / 미전달 복구 카드) |
| 수집·카드 A/B 회귀 (e587342 vs f905c28, 실제 원본 읽기 전용) | 진단 8종·state·keepodd-events 동일, 변경 강제 시 `SWAGKEYS_SUMMARY_JSON` 페이로드 동일 |
| Discord 발송 A/B (mock fetch, 실발송 없음) | 양쪽 동일 embed 2건(라이브 변경 반영), `username=SWAGKEYS Updates`, 발송 후 state 갱신 로그 일치 |

## 운영 반영 전 확인 사항

1. `check.sh`의 `gh run list/view --log`는 Pickle 환경의 `gh`(GitHub App 연결)로 1시간에 3회 호출한다.
   App 권한이 막히거나 rate limit이면 `hold`로 안전하게 멈춘다(알림만 안 감).
2. 운영 저장소 `/workspace/keyboard-alert`가 아직 `f905c28`이고 로컬 변경(`M swagkeys-state.json`,
   `?? keepodd-events.json`)이 있다. 이번 브랜치를 병합한 뒤 fast-forward로 동기화해야 CLI가 생긴다.
3. 마커 `state/degraded-alert.json`은 스케줄 액션 `state/`에 남는다(기존 `swagkeys-state.json` 기준선과 동일한 보존 방식).
   손상되면 자동으로 덮어쓰지 않고 `hold`로 멈추므로, 알림이 멈추면 이 파일을 먼저 본다.
4. 3시간 알림은 사용자가 이미 승인한 "3시간 연속 degraded 채팅 알림"이며, 디스코드 시스템 알림 정책은 바꾸지 않는다.
5. 카드 전달 exactly-once는 실행 계층(피클 채팅)에서 보장되지 않는다. intent/lease로 전달 전 중복과 잘못된 완료를
   막고, 전달 후 `mark` 사이에 실행이 죽으면 다음 시간에 한 번 더 올 수 있다(문서화된 한계).
