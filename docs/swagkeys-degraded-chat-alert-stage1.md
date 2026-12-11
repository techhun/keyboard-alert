# SWAGKEYS 3시간 연속 degraded 채팅 알림 1단계

PR #50의 검토용 구현이다. Slow 수집과 SWAGKEYS의 채팅 전용 알림 정책을 유지한다.
장애 연속 시간은 부분 복구 중에도 유지되는 health의 `degradedSince`에서 계산한다.
3시간을 넘긴 장애와 이후 복구는 별도 카드로 처리한다.

## 판단 근거

`check`는 최신 완료 Slow 실행의 목록·상세·로그 및 해당 실행의 health 파일을 대조한다.
최대 실행 나이는 45분이며 해당 실행과 SWAGKEYS 단계가 성공해야 한다.
다음 자료 중 하나라도 결합되지 않으면 `hold`로 끝내고 마커 파일에 쓰지 않는다.

- 실행 ID, 양의 attempt, 종료 시각이 목록·상세·snapshot에서 일치한다.
  실행 및 job 메타데이터에서 attempt를 읽고, 로그 조회에도 같은 attempt를 명시한다.
  설치된 gh 2.46의 `run list/view --json`에는 attempt가 없어 메타데이터는 `gh api`를 사용한다.
- snapshot의 `healthRef`는 40자 SHA이고, 고정 SHA로 읽은 파일과 SWAGKEYS 단계가
  포함된 로그의 SHA256이 각각 `healthSha256`, `logSha256`과 일치한다.
- `collectedAt`은 실행 종료 이후이며 최근 30분 이내다. health 파일의 마지막
  변경 커밋 시각이 없거나, 실행 종료보다 10분 넘게 늦거나, 수집 이후이면 보류한다.
  상태가 같으면 producer가 파일을 다시 저장하지 않으므로 오래된 변경 커밋도 유효하다.
  health JSON의 파일 수준 `updatedAt`은 판정 시계로 사용하지 않는다.
- roadmap, status, reservations, instock에 서로 배타적인 fresh 또는 fallback
  증거가 한 종류씩 있어야 한다. 로그의 fallback 집합과 health의 fallback 집합은
  순서와 관계없이 정확히 같아야 한다. 하드 실패, 출처가 불명확한 fallback,
  누락 및 모순 증거는 보류한다. 복구에는 4원본 fresh와 정상 health가 필요하다.

## 전달 계약과 마커

장애, 복구, 장애 escalate, 복구 escalate는 각각 pending 및 delivered 필드를 가진다.
intent는 episode, lane, 시도 번호를 결합한다. 라이브러리와 CLI에서 현재 pending의
정확한 intent가 있어야 전달 결과를 기록한다. 마커는 잠금 내에서 읽고 변경하며
임시 파일 동기화, rename, 디렉터리 동기화를 거쳐 저장한다.

- 새 intent가 발급되면 600초 lease를 건다. `mark --outcome failed`로 미전달 여부를
  확인한 경우에만 lease 종료 후 재시도한다. 최대 6회 실패 후 해당 lane의 운영자
  escalate를 열며 같은 정책을 적용한다.
- `mark --outcome unknown` 또는 확인 결과 없이 만료된 lease는 `unknown`으로
  영속 기록한다. 이후 같은 intent를 자동 재전송하지 않는다. 발급 후 종료나
  성공 응답 유실은 다음 평가에서 명확한 미전달로 바뀌지 않는다.
  복구 평가에서는 전달 불명 또는 재시도 상한에 도달한 episode를 보존하고,
  다른 열린 episode를 최신순으로 평가한다. 한 실행에서 발급하는 카드는 최대 한 장이다.
- 전달이 완료된 lane은 정확히 같은 intent의 `delivered` 재기록만
  `already-delivered`를 반환한다. 불일치 intent는 `intent-mismatch`,
  같은 intent의 `failed` 또는 `unknown`은 `outcome-conflict`로 거부한다.
- 복구가 먼저 확인되면 아직 발급 중인 장애 카드의 lease를 존중한다.
  이후 전달 불명 상태는 `unresolvedAlert`에 보존하고 복구 payload에
  `alertDeliveryUnknown`으로 전달한다. 명시적으로 실패한 장애와 구분한다.
  닫힌 episode에 불확실한 이력이 있으면 pruning 대상에서 제외한다.
- v3은 intent·시도 횟수·시각 순서·lease·전달 기록·상태 전이를 검사한다.
  이전 공유 escalate 슬롯이 남은 파일은 기존 두 lane의 이력을 확인할 수
  없어 원본을 보존한 채 보류한다. 운영자가 이력과 채팅 전달 여부를 대조해야 한다.
  구버전 코드에는 v3 파일이 미지원 버전으로 인식된다.

```sh
node scripts/swagkeys-degraded-alert.mjs status --marker state/degraded-alert.json
node scripts/swagkeys-degraded-alert.mjs mark --marker state/degraded-alert.json \
  --episode "$episode" --kind "$kind" --intent "$intent" --outcome "$outcome"
```

escalate 기록에는 `--source alert|recovery`도 사용할 수 있다.
기록 자체가 실패하면 동일 intent의 기록만 다시 시도한다. 실제 전달의
exactly-once와 운영 채팅 수신 확인은 전송 계층의 보장에 의존한다.

## 제안 스크립트와 검증

`proposed-scheduled-action/check.sh`, `snapshot.mjs`, `action.md`는 검토용이다.
각 실행은 자체 임시 ref로 watcher-state를 fetch하여 SHA를 고정한다. fetch가
실패하면 캐시를 대신 읽지 않는다. 완료 표식이 있고 3시간이 지난 증거만 정리한다.
변동 수집은 OS 잠금과 실행별 기준선 사본을 사용하며 Discord 환경변수를 제거한다.
수집 성공 시 기존 요약을 그대로 허용하며, 실패 또는 강제 종료된 사본은 승격하지 않는다.

코드 예산은 증거 단계 전체 240초(순차 외부 명령 최대 합계 230초와 로컬 처리 여유),
변동 수집 45초, 기동·정리 여유 60초로 345초다. 플랫폼 자체의 시간 제한과
운영 환경에서의 실측은 별도 확인 대상이다.

```sh
node --test tests/*.test.mjs
python3 verification/check_sh_scenarios.py
```

통합 검증은 임시 상태와 스텁 GitHub·수집기를 사용한다. 실제 CLI와 Bash,
독립 프로세스 및 SIGKILL은 그대로 사용한다. 첨부 검토 ZIP 원본과 외부 전송
시스템은 이 검증의 대상에 포함되어야만 별도 판정할 수 있다.
