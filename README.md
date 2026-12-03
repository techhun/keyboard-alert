# keyboard-alert

키보드 관련 매물·커뮤니티·공제·생산 일정의 변경을 수집해 Discord(및 일부 ntfy)로 알리는 개인용 GitHub Actions 프로젝트입니다.

## 감시 대상

| 소스 | 감시 내용 | 알림 기준 | 상태 파일 |
| --- | --- | --- | --- |
| Guheyo | 키보드 장터 `판매 → 키캡` | **신규 판매글 URL만** 알림. 기존 글의 제목·가격·본문 수정은 감지하지 않음 | `guheyo-state.json` |
| DCInside | 기계식키보드 갤러리 `⚡떴냐` 탭 | 기준 글 번호보다 새 글 | `dcinside-tteotnya-state.json` |
| GEONWORKS GB | GB Schedule | 신규/변경/목록 제거 | `geonworks-state.json` |
| GEONWORKS Release | Release Schedule | 신규/변경/목록 제거 | `geonworks-release-state.json` |
| ProtoTypist | Keyboard / GMK / Keyset 진행 보드 | 신규/상태·배송예정 변경/목록 제거 | `prototypist-state.json` |
| SWAGKEYS | 분기별 Keycap Roadmap + Keycap Status + `예약판매 품목 현황`/`일반 품목 입고 현황` | 공지, 분기 이동·신규 배치·로드맵 제외, 진행상황 변경, 예약판매 신규 등록·상태/판매일정/입고일정 변경, 공제 마감 D-3·D-1·D-day | `swagkeys-state.json` |
| Oblotzky Industries | Schedule | 신규/Last Updated·Status 변경/목록 제거 | `oblotzky-state.json` |
| NovelKeys | Product Updates | 신규/Current Status·Estimated Arrival 변경/목록 제거 | `novelkeys-state.json` |
| KBDfans | Product Updates | 신규/상태·ETA·진행률·최신 업데이트 변경/목록 제거 | `kbdfans-state.json` |
| CannonKeys | Project Updates | 신규/상태·ETA·GB 일정·최신 업데이트 변경/목록 제거 | `cannonkeys-state.json` |
| Deskhero | Keyboard / Keyset / Deskmat / Accessory Group Buy/Preorder Updates | 신규/전체 Status·Notes 변경/목록 제거. 동일 제품이 최근 갱신 강조행과 전체 목록에 중복되면 서로 다른 메모를 합쳐 보존 | `deskhero-state.json` |
| Omnitype | Product Updates | 신규/예상 일정·요약/부품별 진행 변경/목록 제거 | `omnitype-state.json` |

## 실행 구조

Fast/Slow 수집은 외부 스케줄러 **cron-job.org**를 사용하며 GitHub Actions의 `schedule:` 트리거를 사용하지 않습니다. 별도의 workflow watchdog만 cron-job.org 자체 중단이나 dispatch/성공 실행 정체를 감지하기 위해 GitHub Actions `schedule:`을 보조적으로 사용합니다.

### Fast

`.github/workflows/keyboard-alert-fast.yml`

- Guheyo
- DCInside `⚡떴냐`
- 실행 주기: **1분**
- concurrency: `keyboard-alerts-fast`

### Slow

`.github/workflows/keyboard-alert-slow.yml`

- GEONWORKS GB
- GEONWORKS Release
- ProtoTypist
- SWAGKEYS
- Oblotzky Industries
- NovelKeys
- KBDfans
- CannonKeys
- Deskhero
- Omnitype
- 실행 주기: **10분**
- concurrency: `keyboard-alerts-slow`

변경 빈도가 낮고 Notion 등 외부 페이지의 응답이 느릴 수 있는 감시원을 fast workflow와 분리해, 느린 소스가 Guheyo/DCInside 알림을 지연시키지 않도록 구성합니다.

### Workflow Watchdog

`.github/workflows/keyboard-alert-watchdog.yml`

- GitHub Actions에서 **15분 간격**으로 실행
- Fast 최근 `workflow_dispatch`: **5분 이내**
- Fast 최근 성공 실행: **10분 이내**
- Slow 최근 `workflow_dispatch`: **25분 이내**
- Slow 최근 성공 실행: **35분 이내**
- 같은 정체 상태에서는 반복 알림을 보내지 않고, 정상 범위로 돌아오면 복구 알림 1회 전송
- 상태는 `workflow-watchdog-state.json`에 저장

이 watchdog은 cron-job.org가 dispatch를 멈추거나 GitHub Actions 실행이 장시간 성공하지 못하는 상황을 감지합니다. 다만 GitHub Actions 플랫폼 자체가 전체적으로 중단되어 watchdog workflow도 실행되지 않는 경우까지는 자체적으로 감지할 수 없습니다.

### 외부 Heartbeat

Fast/Slow 및 GB 주 스케줄 workflow는 선택적으로 Healthchecks.io Ping URL에 실행 신호를 보낼 수 있습니다.

- 시작 시 `/start`
- 정상 완료 시 기본 Ping URL
- workflow 실패 시 `/fail`
- Healthchecks.io 통신 실패는 기존 수집 workflow를 실패시키지 않고 로그 경고만 남김
- Secret이 비어 있으면 heartbeat 단계는 자동으로 skip
- GitHub Actions 또는 cron-job.org가 Fast/Slow 실행 자체를 멈추면 외부 서비스에서 마지막 성공 ping 기준으로 감지 가능

권장 체크 설정:

| Check | Period | Grace Time | 목적 |
| --- | ---: | ---: | --- |
| Fast | 5분 | 5분 | 최근 성공이 약 10분 이상 없을 때 감지 |
| Slow | 20분 | 15분 | 최근 성공이 약 35분 이상 없을 때 감지 |
| GB primary | 매일 08:00 KST (Cron `0 8 * * *`) | 30분 | 오전 정규 실행 누락/실패 감지 |

GB의 cron-job.org 08:00 요청 body는 `{"ref":"main","inputs":{"dry_run":false,"primary":true}}`로 설정합니다. 기존 GitHub 예약 및 Pickle 예비 실행은 `primary`를 생략하여 주 실행 누락을 가리지 않도록 합니다. GitHub 자체 예약(`schedule`)이 자정을 넘어 지연되어 당일 08:00 KST 이전에 실행된 경우에는 발송 및 원장 변경 없이 종료합니다. 08:00 이후의 예비 발송, 명시적 dispatch, dry-run, 기존 중복 방지는 그대로 유지합니다. Dry-run은 heartbeat 및 시스템 오류 알림을 보내지 않습니다. 실발송 실행 자체가 실패하면 기존 시스템 Discord에도 오류 알림을 시도합니다. Heartbeat 성공은 workflow 완료 신호이며 개별 소스의 degraded/skipped 경고 또는 실제 Discord 수신을 보장하지 않습니다.

Healthchecks.io Ping URL 자체가 인증 정보 역할을 하므로 저장소 코드나 로그에 직접 남기지 않고 GitHub Actions Secret으로만 관리합니다.

## 시스템 상태 알림

별도 Discord 채널(권장 이름: `알림-시스템`)로 감시 서비스 자체의 장애와 복구를 알릴 수 있습니다.

- 각 소스가 재시도 후에도 실패하면 **오류 전환 시 1회** 알림하고, 장애가 계속되면 **12시간 간격으로 지속 장애 재알림**
- 같은 장애가 계속되는 동안에는 반복 알림을 보내지 않음
- 이후 정상 수집이 확인되면 **복구 알림 1회** 전송
- GitHub Actions의 state 저장 등 workflow 자체가 실패하면 별도 workflow 오류 알림 전송
- workflow watchdog이 Fast/Slow 실행 정체를 감지하면 별도 실행 감시 오류/복구 알림 전송
- 오류가 발생한 실행의 GitHub Actions 링크를 Discord 알림 제목에 연결

SWAGKEYS 수집 실패는 Pickle(사용자 채팅) 쪽에서 보고하므로, 이 프로젝트는 SWAGKEYS의 상태(`system-health-slow.json`)만 기록하고 디스코드 시스템 채널로는 오류·복구 알림을 보내지 않습니다(`scripts/system-health.mjs`의 `PICKLE_REPORTED_SOURCES`).

상태는 용도별로 분리해 저장합니다.

- `system-health-fast.json`
- `system-health-slow.json`
- `workflow-watchdog-state.json`

## 실행 명령

```bash
npm run check:guheyo
npm run check:dcinside
npm run check:geonworks
npm run check:geonworks-release
npm run check:prototypist
npm run check:swagkeys
npm run check:oblotzky
npm run check:novelkeys
npm run check:kbdfans
npm run check:cannonkeys
npm run check:deskhero
npm run check:omnitype
npm run check:watchdog
npm run system:health -- ...
```

의존성은 `package-lock.json`으로 고정하며 GitHub Actions에서는 `npm ci`를 사용합니다. Playwright는 현재 `1.55.0`으로 고정되어 있습니다.

`SWAGKEYS_SKIP_DISCORD=true npm run check:swagkeys`는 Discord 웹훅 없이 실행되며, 변경이 있으면 `SWAGKEYS_SUMMARY_JSON=` 한 줄(JSON)로 `announcementChanged`·`quarterChanges`·`changes`·`starts`·`announcement`·`schedule`을 출력하고 state와 Keepodd 이벤트는 정상 갱신합니다. `schedule`에는 키보드·GMK 등 전체 품목을 다루는 예약판매/입고 일정 DB 2곳의 신규 등록(`added`)·변경(`changed`)·마감 임박(`closings`)이 담깁니다. Chromium은 두 Notion API 읽기가 모두 실패해 브라우저 fallback이 필요할 때만 실행합니다.

## 알림 Secret

GitHub 저장소의 **Settings → Secrets and variables → Actions**에서 관리합니다.

| Secret | 용도 |
| --- | --- |
| `GUHEYO_DISCORD_WEBHOOK_URL` | Guheyo Discord 알림. 미설정 시 기존 `DISCORD_WEBHOOK_URL`을 fallback으로 사용 |
| `GUHEYO_NTFY_TOPIC` | Guheyo ntfy 알림. 미설정 시 기존 `NTFY_TOPIC`을 fallback으로 사용 |
| `DCINSIDE_DISCORD_WEBHOOK_URL` | 기키갤 `⚡떴냐` 전용 Discord 알림 |
| `GEONWORKS_DISCORD_WEBHOOK_URL` | GEONWORKS GB / Release 알림 |
| `PROTOTYPIST_DISCORD_WEBHOOK_URL` | ProtoTypist 알림 |
| `SWAGKEYS_DISCORD_WEBHOOK_URL` | SWAGKEYS 알림. 미설정 시 기존 `SWG_DISCORD_WEBHOOK_URL`을 fallback으로 사용 |
| `OBLOTZKY_DISCORD_WEBHOOK_URL` | Oblotzky Industries Schedule 알림 |
| `NOVELKEYS_DISCORD_WEBHOOK_URL` | NovelKeys Product Updates 알림 |
| `KBDFANS_DISCORD_WEBHOOK_URL` | KBDfans Product Updates 알림 |
| `CANNONKEYS_DISCORD_WEBHOOK_URL` | CannonKeys Project Updates 알림 |
| `DESKHERO_DISCORD_WEBHOOK_URL` | Deskhero Group Buy/Preorder Updates 알림 |
| `OMNITYPE_WEBHOOK_URL` | Omnitype Product Updates 알림. 미설정 시 기존 `DISCORD_WEBHOOK_URL`을 fallback으로 사용 |
| `SYSTEM_DISCORD_WEBHOOK_URL` | `알림-시스템` 채널의 장애/복구/워크플로 오류/실행 감시 알림 |
| `HEALTHCHECKS_FAST_URL` | Fast workflow용 Healthchecks.io 기본 Ping URL |
| `HEALTHCHECKS_SLOW_URL` | Slow workflow용 Healthchecks.io 기본 Ping URL |
| `HEALTHCHECKS_GB_URL` | GB 08:00 주 스케줄 전용 Healthchecks.io 기본 Ping URL |

각 서비스의 webhook과 heartbeat Ping URL은 서로 분리해 운용하는 것을 기본으로 합니다.

## 상태 저장 원칙

- 최초 실행은 현재 데이터를 baseline으로 저장하고 과거 항목을 알리지 않습니다.
- 알림을 보내야 하는 변경이 있는데 해당 알림 채널이 설정되지 않았거나 전송에 실패하면 가능한 범위에서 state를 넘기지 않아 다음 실행에서 다시 처리합니다.
- Guheyo는 신규 글만 감시하며, 이미 본 URL의 수정은 의도적으로 무시합니다.
- DCInside는 `search_head=110` 필터와 각 행의 `⚡떴냐` 카테고리를 함께 검증합니다.
- GEONWORKS / ProtoTypist / SWAGKEYS / Oblotzky / NovelKeys / KBDfans / CannonKeys / Deskhero / Omnitype에서 기존 항목의 **목록 제거**가 감지되면 해당 소스를 즉시 한 번 더 읽고, 두 번 연속 같은 제거가 확인될 때만 제거 알림과 state 갱신을 수행합니다.
- 두 번째 확인에서 항목이 다시 나타나거나 제거 목록이 달라지면 해당 제거를 확정하지 않아 일시적인 부분 로딩을 삭제로 오인하지 않습니다.
- SWAGKEYS는 Notion의 `Loading`, `No results`, 오류 placeholder 등을 정상 제품으로 저장하지 않으며, 상태표를 일시적으로 읽지 못하면 마지막 검증된 상태를 재사용합니다.
- `SWAGKEYS_SKIP_DISCORD=true`(Pickle 실행)일 때는 Discord 전송만 생략하고 state·Keepodd 이벤트는 정상 갱신합니다. 이 값이 없고 웹훅도 없으면 기존과 같이 변경을 보류하고 state를 넘기지 않습니다.
- system health는 정상→오류, 오류→정상처럼 상태가 바뀔 때만 Discord 알림을 보내 중복 장애 알림을 막습니다.
- workflow watchdog도 정상→정체, 정체→정상 전환 때만 Discord 알림을 보내 반복 알림을 막습니다.
- runtime state의 기준은 `watcher-state` 브랜치이며, workflow 시작 시 해당 브랜치의 state를 복원한 뒤 그 복원본을 실행별 baseline으로 보관합니다.
- dependency 설치나 state 복원이 실패하면 뒤쪽 수집·state 저장 단계가 오래된 checkout 파일로 계속 진행되지 않도록 차단합니다.
- state 저장 시 이번 실행에서 baseline 대비 실제로 변경된 파일만 대상으로 하며, restore 이후 원격 `watcher-state`가 달라졌으면 stale overwrite를 거부합니다.
- workflow의 state push는 `git pull --rebase` + `git push`를 재시도하고, stage 후 변경이 없으면 빈 commit 없이 정상 종료합니다.

## 주요 스크립트

```text
scripts/
├─ check-guheyo.mjs
├─ check-dcinside.mjs
├─ check-geonworks.mjs
├─ check-geonworks-release.mjs
├─ check-prototypist.mjs
├─ check-swagkeys.mjs
├─ lib/swagkeys-schedule.mjs
├─ check-oblotzky.mjs
├─ check-novelkeys.mjs
├─ check-kbdfans.mjs
├─ check-cannonkeys.mjs
├─ check-deskhero.mjs
├─ check-omnitype.mjs
├─ check-workflow-watchdog.mjs
├─ healthchecks-ping.mjs
└─ system-health.mjs
```

각 스크립트 이름과 상태 파일 이름은 감시 소스 기준으로 통일되어 있습니다.

## 수동 실행

GitHub의 **Actions** 탭에서 다음 workflow를 직접 실행할 수 있습니다.

- `Keyboard alerts (fast)`
- `Keyboard alerts (slow)`
- `Keyboard alerts watchdog`

테스트용 알림이 필요한 경우 production state를 변경하지 않는 별도 one-shot workflow를 사용하고, 테스트 후 제거하는 방식을 권장합니다.

## cron-job.org 설정

- Fast: `keyboard-alert-fast.yml` → 1분 간격
- Slow: `keyboard-alert-slow.yml` → 10분 간격

두 cron job 모두 `POST`로 GitHub `workflow_dispatch` endpoint를 호출하고 request body는 `{"ref":"main"}`을 사용합니다. Watchdog은 cron-job.org와 독립성을 유지하기 위해 GitHub Actions의 15분 `schedule:`로 실행합니다.

### SWAGKEYS SWG/SWS 분기 · GB 시작 알림 보호 (2026-11-03)

- SWG와 SWS는 로드맵에서 같은 `1분기(Q1)`~`4분기(Q4)` 명칭을 재사용한다. 각 분기의 **모든 Notion collection view**를 읽어 통합하며 SWG/SWS 제품이 서로 덮어써지지 않아야 한다. 브라우저 fallback도 같은 분기의 항목을 합친다.
- 현재 상태/이벤트 포맷은 `quarters.Q1~Q4`를 유지해 Keepodd 연동을 변경하지 않는다. 날짜 매핑은 기존 SWG canonical key를 보존하고 SWS는 `sws:<key>`로 구분하여 `SWG Beige` / `SWS Beige`의 날짜가 섞이지 않도록 한다.
- 기존 `watcher-state/swagkeys-state.json`에서 SWG Q4가 누락된 것은 과거 파서 오류다. **최초 v2 레이아웃 적용 시 과거 SWG Q4 10개를 신규 GB로 역생성하지 않는다.** 정상 수집된 검증 상태만 `roadmapLayoutVersion: 2`로 저장한다.
- 로드맵 날짜가 실제 확인된 제품은 한국시간 시작일 당일~최대 7일 이내, 종료일 미경과일 때 **GB 시작**을 독립 알림으로 생성한다. `gbStartsNotified`에 제품별 알림을 보낸 시작일을 저장하고 재실행해도 재전송하지 않는다. 저장 실패/웹훅 오류 시 기존 원장/상태를 잘못 완료 처리하지 않는다.
- GB 시작은 **별도 note_changed 이벤트**로 Keepodd에 누적한다(`new_gb` 중복 방지). 실제 Notion 생산상태가 `Not started`여도 일정 도래 알림을 생성할 수 있으며 생산상태 자체를 임의 변경하지 않는다.
- 기존 다른 수집기/상태/웹훅 워크플로를 변경하지 않는다. 검증: `npm test` 및 PR CI, 최초 상태 변경 건수, 야간 스케줄/중복 알림, Nightshift 10/30~11/13 수집 확인. 운영 데이터 복구: 이 변경 전 main `58725bf4b12334199b3e3921a91bb76d3ca5e889` 재배포. `watcher-state` JSON은 코드 롤백만으로 복원되지 않으므로 백업/비교 후 대응.

### GB 마감 알림 (Keyboard Alert 단독, 2026-11-10)

기존 Keyboard Alert 수집 결과에서 **지온웍스·스웨그키 GB 종료일**을 확인하고 **D-3 / D-1 / 마감 당일** 기존 Discord 웹훅으로 발송합니다. **Keepodd·개인 Notion DB·Notion API·추가 토큰은 사용하지 않습니다.** 기존 1분 Fast/10분 Slow 수집과 신규/변경 GB 알림 로직은 수정하지 않습니다.

- **지온웍스:** `watcher-state/geonworks-release-state.json`의 최신 Release Schedule을 사용합니다. `saleType = Group Buy`, `fixed = 확정 / Fixed`, `status = For Sale`인 상품에서 정확히 기입된 `start`와 `end` 날짜만 사용합니다. IC, Fixed 미확정, In-Stock, 완료 상품, 종료일 누락은 제외합니다.
- **스웨그키:** `watcher-state/swagkeys-state.json`의 `roadmapDates`를 사용합니다. 현재 `quarters`에 실제 포함된 SWG/SWS 상품 중 정확한 `saleStart`·`saleEnd`가 모두 있는 항목만 사용합니다. 예정된 날짜가 없거나 로드맵에서 제거된 상품은 제외하며, `fallbackSince`가 남아 있거나 검증된 로드맵 구조가 아닌 경우 **스웨그키 알림만 건너뜁니다**(지온웍스 알림은 계속 발송).
- **소스별 장애 격리 (2026-11-13):** 두 벤더의 스냅샷 읽기·검증·마감 추출을 **독립적으로** 수행합니다. 한 벤더가 fallback 상태·72시간 초과·형식 오류·파일 누락이면 `console.warn`으로 사유를 남기고 정상 벤더의 알림은 그대로 발송합니다. **두 벤더가 모두 사용할 수 없을 때만** 워크플로가 실패(exit 1)합니다. 이전에는 스웨그키 노션 로드맵이 봇 차단으로 fallback에 들어가면 지온웍스 마감 알림까지 전부 중단됐습니다(2026-11-12 실행 실패).
- **공통 보호:** 저장된 일정 정보가 72시간보다 오래되었거나 시각이 비정상인 경우 그 소스의 전송만 하지 않습니다. 시작 전, 종료일 경과, 날짜 역전, D-3/D-1/당일 이외 기간도 알리지 않습니다. 날짜의 **종료 시각**을 알 수 없다면 마감 당일은 날짜 기준 알림이며 정확한 마감 시각을 보장하지 않습니다.
- **스케줄:** `.github/workflows/keyboard-alert-gb-deadlines.yml` 독립 작업, 매일 09:15 KST(UTC 00:15). GitHub Actions 예약 실행은 지연 또는 누락될 수 있으며 D-day 소급 알림은 보내지 않습니다. 기존 cron-job.org Fast/Slow를 변경하지 않습니다.
- **알림 채널:** 기존 `GEONWORKS_DISCORD_WEBHOOK_URL`과 `SWAGKEYS_DISCORD_WEBHOOK_URL`(없으면 `SWG_DISCORD_WEBHOOK_URL`)을 재사용합니다. 별도 채널/웹훅/Secret 추가가 필요 없습니다. 기존에 웹훅을 설정해 사용 중이더라도 실제 메시지 전달 성공은 운영 실행에서 별도 확인해야 합니다.
- **중복 방지:** 이 저장소의 독립적인 `gb-reminder-state` 브랜치에 `gb-deadline-state.json` 기록. SHA-256(`출처·상품명·GB 시작일·종료일·D단계`) 키를 Discord 전송 **전에 예약**합니다. 동일 단계 중복 전송을 방지하고, 실패 시 `reserved`는 자동 재발송하지 않습니다. 발송 기록 브랜치는 수집 상태와 분리되어 있습니다.
- **테스트:** `npm test` 및 CI의 `Smoke GB deadline dry-run from current watcher snapshots`에서 실제 운영 `watcher-state`를 읽되 메시지/상태 변경은 하지 않습니다. 테스트는 한 벤더가 fallback/파일 누락이어도 다른 벤더 마감 알림이 정상 반환되는지, 두 벤더 모두 실패할 때만 예외가 나는지 검증합니다. Actions의 `Run workflow`도 `dry_run=true`가 기본이며 발송 없이 계산 결과만 출력합니다. 수동 `dry_run=false`는 실제 발송이므로 주의해야 합니다.
- **배포/복구:** 배포 후 첫 실제 알림은 대상 GB가 D-3/D-1/당일이 되는 날짜에만 발생합니다. 문제 시 `keyboard-alert-gb-deadlines.yml`의 예약 실행을 중단하고 이 변경 전 정상 main `8f8455233ba8b0f4381bfa8a59f662badc323233`으로 코드 롤백합니다. 알림 상태 브랜치는 재배포 후 중복 방지를 위해 보존합니다.
