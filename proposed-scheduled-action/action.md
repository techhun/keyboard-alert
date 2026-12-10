---
title: "⌨️ 스웨그키 공제·입고 모니터링"
kind: scheduled-action
schedule:
  - repeat: interval
    every: "1h"
---

피클 환경에서 스웨그키(SWAGKEYS) 노션 4곳(`Keycap Roadmap 2026`, `SWG 진행현황`, `예약판매 품목 현황`, `일반 품목 입고 현황`)을 주기적으로 조회해 변동·신규·마감 알림을 **피클 채팅**과 **디스코드**(웹훅 설정 시)로 전달하고 `techhun/keyboard-alert`의 `watcher-state` 브랜치를 최신화한다.

매시간 `check.sh`가 두 가지를 확인하고, 필요할 때만 이 실행을 연다.

1. **3시간 연속 degraded(장기 fallback) 알림**: 최근 Slow 실행과 SWAGKEYS 수집 상태를 대조해 3시간 이상 연속 degraded면 알림, 복구되면 복구 카드 1회. 미전달을 확인한 시도가 6회에 이르면 운영자 카드로 알린다. 전달 여부를 확인할 수 없는 카드는 마커에 남기고 자동 재전송하지 않는다.
2. **변동 수집**: `state/swagkeys-state.json` 기준으로 실제 변동이 1건 이상 감지될 때 실행을 연다. 수집은 실행별 임시 state 사본에서 확인만 하고, 실제 기준선은 이 실행(1절)이 갱신한다.

이 실행은 두 출력을 함께 받을 수 있다. **서로 독립**이며, 한쪽이 실패해도 다른 쪽은 그대로 진행한다.

- `SWAGKEYS_DEGRADED_ALERT_JSON=...` — degraded/복구/전달실패 카드 (0절)
- `SWAGKEYS_SUMMARY_JSON=...` — 이번 시간 변동 요약 (1절)

## 0. 장기 degraded 알림 처리 (1단계)

`check.sh`가 `SWAGKEYS_DEGRADED_ALERT_JSON=...` 한 줄을 출력했다면 그 줄을 **변동 보고보다 먼저** 처리한다.

1. 한 줄의 JSON을 파싱한다: `action`(`alert`/`retry-alert`/`recover`/`retry-recover`/`escalate`), `reason`, `type`(`degraded`/`recovered`/`delivery-failed`), `episodeKey`, `degradedSince`, `durationMinutes`, `fallbackSources`, `undeliveredAlert`, `alertDeliveryUnknown`, `attempts`, `escalateAttempts`, `escalateSource`, `intentId`, `leaseUntil`, `markerPath`.
2. 카드를 만든다. `durationMinutes`는 시간/분으로 바꿔 적고(예: 3시간 12분), `fallbackSources`는 원본 이름(`roadmap`, `status`, `reservations`, `instock`)을 그대로 쓴다.
   - `type=degraded`:
     ```
     ⚠️ SWAGKEYS 수집 지연 · N시간 M분
     일부 원본이 저장된 데이터로 대체된 상태가 계속되고 있어요.
     대체 중: <fallbackSources>
     시작: <degradedSince KST>
     영향: 키캡 로드맵/진행현황/예약·입고 일정 변동 알림이 늦거나 빠질 수 있습니다.
     ```
   - `type=recovered`, `undeliveredAlert=false`, `alertDeliveryUnknown=false`:
     ```
     ✅ SWAGKEYS 수집 복구 · N시간 M분 만에 종료
     네 원본 모두 다시 정상 조회되고 있어요.
     ```
   - `type=recovered`, `undeliveredAlert=true` — 지연 알림이 채팅으로 전달되지 못한 채 복구된 경우. 지연 사실을 처음 알리는 카드이므로 기간·원본을 함께 적는다:
     ```
     ✅ SWAGKEYS 수집 복구 · N시간 M분 만에 종료
     네 원본 모두 다시 정상 조회되고 있어요.
     (지연 알림이 전달되지 못해 지금 함께 알려드립니다. 대체 중이던 원본: <fallbackSources>)
     ```
   - `type=recovered`, `alertDeliveryUnknown=true` — 지연 알림의 도착 여부를 확인할 수 없었던 경우:
     ```
     ✅ SWAGKEYS 수집 복구 · N시간 M분 만에 종료
     네 원본 모두 다시 정상 조회되고 있어요.
     (앞서 발급된 지연 알림의 전달 여부는 확인하지 못했습니다. 대체 중이던 원본: <fallbackSources>)
     ```
   - `type=delivery-failed` (`escalate`) — 알림/복구 카드의 미전달이 6회 확인된 상태. 이 카드도 4번의 재시도 규칙을 따른다:
     ```
     ⚠️ SWAGKEYS 알림 전달 실패 · N시간 M분
     수집 지연 알림을 <attempts>회 보내지 못해 자동 재시도를 멈췄어요.
     현재 상태: <degradedSince 이후 지속 중 | 복구됨>
     확인: state/degraded-alert.json
     ```
     지연이 아직 지속 중이면 위 문장 뒤에 `대체 중: <fallbackSources>`를 덧붙인다. `escalateSource=recovery`면 "복구 알림"을 보내지 못한 것이다.
3. 발급된 intent마다 카드 전송을 한 번 시도한다. 같은 payload가 다시 표시되어도 새 발송 요청으로 취급하지 않는다. 전송 시도의 결과를 확인한 뒤 받은 `intentId`를 그대로 사용해 기록한다.
   ```bash
   node /workspace/keyboard-alert/scripts/swagkeys-degraded-alert.mjs mark \
     --episode "<episodeKey>" --kind "<kind>" --intent "<intentId>" \
     --marker "<markerPath>" --outcome "<outcome>"
   ```
   - `kind`는 `type=degraded`면 `alert`, `type=recovered`면 `recover`, `type=delivery-failed`면 `escalate`. `escalate`에는 `--source "<escalateSource>"`를 추가한다. `markerPath`는 JSON의 값을 사용하며, 없으면 `state/degraded-alert.json`을 쓴다.
   - 도착이 확인되면 `--outcome delivered`를 기록한다. 미전달이 확인되면 `--outcome failed`를 기록한다. 요청이 끊겼거나 도착 여부를 확인할 수 없으면 `--outcome unknown`을 기록한다.
   - 잠금 등으로 기록이 실패하면 같은 intent와 outcome으로 최대 3회까지 다시 시도한다. `already-delivered` 또는 `already-recorded`이면 기록을 마친다. `intent-mismatch`, `outcome-conflict`, `episode-closed` 등으로 거부되거나 기록을 끝내지 못하면 원인을 한 줄로 알린다. 기록 결과와 관계없이 같은 카드를 다시 보내지 않는다.
4. 미전달이 확인된 intent만 lease 종료 뒤 다음 시간에 재시도한다. alert/recover는 각각 최대 6회까지 시도하고, 그 뒤 해당 lane의 운영자 카드(escalate)를 연다. escalate도 같은 규칙으로 최대 6회까지 시도한다.
   - 전달 결과 기록 없이 실행이 종료되면 다음 유효 평가에서 만료된 lease를 `unknown`으로 기록한다. 전달 불명이나 재시도 상한에 도달한 intent는 마커에 남으며 `status`로 확인할 수 있다.
5. `[silent]`로 넘기지 않는다. degraded 알림은 사용자에게 실제로 가야 하는 알림이다.

## 1. 실행 절차

1. 작업 디렉터리: `/workspace/keyboard-alert` (`main` 최신 pull 및 `origin/watcher-state`에서 `swagkeys-state.json`, `keepodd-events.json` 체크아웃 또는 복사).
   - Node.js 경로: `/workspace/.node/bin/node` (없으면 시스템 `node` 확인).
2. 디스코드 웹훅 확인:
   - `/workspace/secrets/swagkeys-discord-webhook.txt` 파일이 있으면 `SWAGKEYS_DISCORD_WEBHOOK_URL` 환경변수로 전달해 실행한다(`SWAGKEYS_SKIP_DISCORD` 미설정 → 디스코드 전송 + 상태 갱신).
   - 아직 웹훅 파일이 없으면 `SWAGKEYS_SKIP_DISCORD=1`로 실행해 피클 채팅 전용으로 요약을 받는다.
3. `node scripts/check-swagkeys.mjs` 실행 전후 `swagkeys-state.json`을 보존·비교한다(디스코드 모드에서는 `SWAGKEYS_SUMMARY_JSON`이 출력되지 않으므로 실행 전 `swagkeys-state.json` 백업과 실행 후 `git diff`로 실제 변동 내역을 확인한다).
4. `swagkeys-state.json` 또는 `keepodd-events.json`이 변경되면 `origin/watcher-state` 브랜치에 커밋·푸시한다(`git fetch origin watcher-state` 후 worktree/임시 브랜치로 안전하게 반영). 이어서 `scheduled-actions/⌨️-스웨그키-공제·입고-모니터링/state/`의 `swagkeys-state.json`과 `keepodd-events.json`도 최신 상태로 복사해 `check.sh` 기준선을 맞춘다.

## 2. 보고 규칙

- 0절 카드가 있으면 먼저 보낸다.
- 변동 요약이 있으면 신규 등록, 상태/일정/입고일/배송예상 변경, 공지 변경, 공제 시작·마감(D-3·D-1·D-day) 등 **실제 변동이 1건 이상 있을 때** 품목명·변동 내용·링크를 정리해 알린다(디스코드 전송 여부도 함께 표기).
- 0절 카드와 변동 보고는 **각각 따로 전달·기록한다**. 카드 전송이 실패해도 변동 보고는 보내고, 변동 보고 처리가 실패해도 이미 보낸 카드의 mark는 마친다. 실패한 쪽은 원인을 한 줄로 알린다(둘 다 침묵하지 않는다).
- 0절 카드도 변동 요약도 없으면 `[silent]`로 마친다.
- 조회나 푸시에 오류가 나면 원인을 짧게 알린다.
