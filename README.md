# web-analytics

웹사이트 방문 통계를 수집·저장하고 내부 API로 제공한다.

**목표:** ddongmy-os와 IWTC의 런타임 의존성 제거. PostgreSQL 인스턴스 재사용, 논리 DB `web_analytics`, Cloudflare RUM 방문(봇 제외) 일별 기록 보존. 외부 제공자가 늘어날 때 별도 지표 테이블·수집 모듈로 확장한다. 현재는 Cloudflare만 지원한다.

## 운영 배포

GitHub Actions가 테스트를 통과한 이미지의 커밋 SHA를 `k8s/kustomization.yaml`에 기록한다. 운영자는 `kubectl apply -f ops/argocd-application.yaml`로 Application을 등록한다. 이후 Argo CD가 `main`의 `k8s/`를 추적한다. 운영 DB는 PostgreSQL 18.6의 `web_analytics`이며 두 CronJob의 시간대는 `Asia/Seoul`이다.

## 구조

```mermaid
flowchart LR
  CF[Cloudflare Web Analytics]
  C[Collector CronJob every 10 min]
  F[Finalizer CronJob 00:40 KST]
  D[(web_analytics DB)]
  A[web-analytics read API]
  M[ddongmy-os /api/traffic]
  I[IWTC /api/traffic]
  C --> CF
  F --> CF
  C --> D
  F --> D
  M --> A
  I --> A
  A --> D
```

- API: Node.js HTTP + TypeScript + PostgreSQL (`pg`), 별도 프레임워크/Redis 불필요. API는 reader 계정만 사용하며 Cloudflare 토큰 없음.
- Collector: 등록된 사이트마다 KST 오늘의 누적 절대 방문 횟수를 조회하고 UPSERT. 사이트별 현재 날짜 1행만 갱신한다.
- Finalizer: 매일 00:40 KST 전날 및 최근 3일의 지연 반영 보정. 보관 범위 내 누락된 과거 날짜를 하루 최대 7일씩 추가 복구한다. 별도 `backfill` 명령으로 특정 범위 누락/미확정 날짜를 재개한다.
- 외부 API 타임아웃 10초, 일시 장애 최대 3회 시도, 지수 백오프+jitter, Retry-After를 고려하며 장시간 제한은 해당 실행을 중단한다. 하루 조회 실패해도 저장된 날짜는 유지한다. DB 실패는 다음 실행에서 복구한다.
- `sites`는 사이트별 식별자 및 의도된 집계 시작일을 소유한다. `cloudflare_rum_daily_visits`는 `(account_id,site_tag,hostname,visit_date)` 기준 PK. 기존 `observed_at`/`finalized_at` 유지. 더 오래된 관측으로 최신 값을 덮지 않는다. siteTag 변경은 기존 통계의 의미를 바꾸므로 별도 이관 계획이 필요하다.
- 새 서비스에서 오늘·최근30일·누적은 **동일한 일별 스냅샷**을 합산한다. Cloudflare가 제공하는 긴 기간 단일 adaptive estimate와 일별 추정치의 합은 다를 수 있다. 따라서 전환 전에 `npm run compare`로 차이를 확인하고 변경된 지표 정의를 승인받아야 한다. 이는 unique people 또는 edge request 수가 아니다.
- 오늘 기록이 있고 수집 시작일부터 최근 30일 범위 안에 누락이 없으면 오늘 방문을 제공한다. 신규 사이트의 첫 29일은 최근 30일 합계만 null이며 누적은 수집 시작일부터 계산한다. 오늘 또는 최근 수집 대상 날짜가 누락되면 503/unavailable, 그보다 오래된 기록이 빠지면 누적/시작일만 null이다.
- 같은 KST 날짜의 잠정 방문 수가 이전보다 작으면 값과 관측 시각을 유지하고, 다음 10분 수집에서 다시 조회한다. 날짜가 바뀐 뒤 처음 관측한 0은 그대로 저장한다. 지난 날짜를 다시 조회하는 일별 보정 및 백필에서는 더 최신인 하향 정정(0 포함)도 반영한다.
- 같은 날의 마지막 정상값은 재조회 실패 시 그대로 제공한다. `checkedAt`은 오늘 스냅샷 관측 시각, `X-Analytics-Stale: true`는 30분 경과 기준(기존 클라이언트가 이 헤더를 전달하는지는 별도 확인). 다음 날 오늘 기록이 없으면 어제의 수치를 오늘로 보여주지 않는다.

## API 계약

`GET /api/traffic` 또는 `/api/traffic/main`, `GET /api/traffic/iwtc`. 알려진 사이트만 DB에서 읽는다. 공개 프론트의 기존 URL과 호환되도록 JSON에 새 필드를 넣지 않는다.

```json
{"status":"available","todayVisits":4,"lastThirtyDaysVisits":24,"totalVisits":29,"totalSince":"2026-06-02","checkedAt":"2026-12-02T05:04:50.223Z"}
```

위 숫자는 기존 운영 API에서 관측한 예시이지 신규 서비스의 실측값이 아니다. `/healthz`는 프로세스, `/readyz`는 DB 접근 확인. 미등록 사이트 404, GET 외 405. 통계 응답 Cache-Control: no-store. 외부 Ingress를 만들지 않는다. 내부 ClusterIP만 사용한다(내부망만으로 강한 인증이 보장되는 것은 아님; 필요하면 NetworkPolicy와 서비스 인증 추가).

## 개발 및 테스트

```bash
npm ci --ignore-scripts
npm test
npm run build
```

Node 22.23.4와 PostgreSQL 18.6으로 검증했다. `TEST_DATABASE_URL`에 폐기 가능한 테스트 DB를 지정하면 스키마·권한·UPSERT 통합 테스트도 실행한다.

## 새 환경 설치 및 기존 데이터 이관 절차

### 1. GitHub 및 사전 점검

처음 이관하는 환경에서는 두 CronJob을 `suspend: true`로 두고 Application의 자동 동기화를 해제한 상태에서 DB와 이력을 검증한다. 아래 절차를 마치면 운영 설정으로 복귀한다. 현재 저장소의 운영 매니페스트는 정기 수집과 자동 동기화를 활성화한다.

```bash
sudo k3s kubectl -n database get svc,sts,pods
sudo k3s kubectl -n default get cronjob site-traffic-finalizer
sudo k3s kubectl -n default get jobs --sort-by=.metadata.creationTimestamp
```

실제 원본 DB `ddongmy`의 RUM 테이블을 백업하고 복원 가능성을 확인한다. legacy `site_visit_stats`(edge) 및 게임 DB는 이관하지 않는다. 대상 소스는 `ops/sites.json`의 main/IWTC, 기존 시작일 2026-06-01/2026-06-02다. 기존 데이터의 실제 범위를 확인하고 불일치하면 원인을 먼저 확인한다.

### 2. DB 생성·권한

DB 관리자 환경에 `database/` 폴더를 복사한 뒤 기존 관리 접속 방식을 이용해 `psql -f database/000_bootstrap.psql`을 **한 번만** 실행한다. 비밀번호 입력은 `\\password`를 통해 진행한다. 스크립트는 신규 DB/역할 전용으로 이미 존재하면 중단되므로 함부로 재실행하지 않는다. 기존 DB 또는 테이블을 삭제하거나 기존 앱 계정 권한을 변경하지 않는다.

- `web_analytics_owner` NOLOGIN, `web_analytics_migrator` LOGIN NOINHERIT + SET ROLE owner: 스키마 및 이관 전용.
- `web_analytics_reader`: SELECT only.
- `web_analytics_writer`: sites SELECT, daily SELECT/INSERT/UPDATE. DELETE 및 스키마 변경 권한 없음.
- 기존 DB의 PUBLIC 권한 정책, pg_hba/네트워크 접근, TLS 정책은 별도 확인한다. 위 SQL은 신규 DB 내부의 역할 경계를 설정하며 다른 기존 DB의 권한까지 자동으로 변경하지 않는다.

필요시 원본 `ddongmy`에 일시적 SELECT 전용 역할을 `ops/legacy-source-reader.sql`로 생성한다. 실제 비밀값은 저장소·Notion·채팅에 넣지 않는다. URI의 비밀번호는 percent encoding한다. `.env.example`은 예시이며 shell에 자동 로드되지 않는다.

### 3. 기존 데이터 이관

두 DB에 안전하게 접근 가능한 신뢰된 운영자 환경에서 (또는 별도 일회성 Job으로 동일 명령 실행) `DATABASE_URL`(migrator), `SOURCE_DATABASE_URL`(원본 reader), `CLOUDFLARE_ACCOUNT_ID`, `SITES_JSON`을 안전하게 환경변수로 설정하고 다음을 실행한다.

```bash
export SITES_JSON="$(cat ops/sites.json)"
npm run build
npm run import:legacy
```

원본 REPEATABLE READ READ ONLY 스냅샷에서 두 사이트만 읽고 대상 트랜잭션으로 일별 데이터와 관측/확정 타임스탬프를 복사한다. 원본의 시작일과 완료된 날짜의 누락이 없는지 점검하고 불일치하면 중단한다. 기본 initial 모드는 원본과 날짜·방문 수·마이크로초 단위 관측/확정 시각이 모두 일치해야 커밋한다. catch-up 모드에서만 더 최신의 대상 행을 보존한다. 같은 관측 시각의 값 충돌은 두 모드 모두 롤백한다. 결과 로그와 함께 사이트별 원본/대상 행수·합계·최초/최종 날짜를 비교한다. 초기 이관에서 대상 DB가 비어 있으면 모든 행 값이 같아야 한다. 이후 원본/대상 비교 시 수집 시점 차이를 고려한다. 소스에는 새 DB 접속정보나 토큰을 전달하지 않는다.

### 4. 새 서비스 shadow 검증

네임스페이스와 필요한 Secrets를 안전한 방식으로 만든다. `web-analytics-reader` 및 `web-analytics-writer` Secret의 `DATABASE_URL`은 각각 별도 역할을 사용한다. `web-analytics-cloudflare` Secret의 `CLOUDFLARE_ANALYTICS_API_TOKEN`은 Account Analytics Read 최소권한 토큰이다. API와 두 CronJob은 이 네임스페이스의 `ghcr-pull` Secret을 참조한다. 이 Secret에는 `ghcr.io/dongmin3891/web-analytics`를 내려받을 수 있는 GHCR 자격 증명이 필요하다. 배포 파일의 SHA 치환과 Secret 생성 확인 후 Argo CD manual sync 또는 `kubectl apply -k k8s` 중 하나의 관리 방식을 사용한다(혼용하지 않음).

```bash
sudo k3s kubectl -n web-analytics rollout status deploy/web-analytics
sudo k3s kubectl -n web-analytics port-forward svc/web-analytics 18080:80
```

다른 터미널: `curl -fsSL http://127.0.0.1:18080/api/traffic/iwtc | jq .` 및 `/api/traffic/main`. 기존 통계 API와 응답 계약·집계 범위 확인. `compare` 스크립트로 최근 완료된 30일 Cloudflare 직접 집계와 일별 DB 합계의 차이도 기록한다(같은 날짜라도 관측 시각 차이가 있을 수 있다). 실제 사용자 페이지에서 정상 표시 여부를 확인한다.

수동 1회 collector 검증:

```bash
sudo k3s kubectl -n web-analytics create job \
  --from=cronjob/web-analytics-collector web-analytics-smoke-$(date +%s)
sudo k3s kubectl -n web-analytics get jobs,pods
```

생성된 정확한 Job 이름으로 `logs job/<name> -c collector`와 완료 상태를 확인한다. finalizer도 별도 수동 Job으로 검증한다. 정상 확인 후 GitOps 설정에서 두 `suspend: false` 변경을 커밋하고 sync한다. 기존 서비스는 이 단계까지 변경하지 않는다. 실제 Job 리소스 사용량과 실행 시간을 확인하여 초기 requests/limits 조정. 10분 주기 `144`회/일; 현재 두 사이트와 한 계정이면 기본적으로 settings 1 + visits 2회/실행, 총 약 432 Cloudflare 요청/일(재시도·일별 보정 제외). 사이트 추가 시 증가한다.

### 5. 기존 서비스 전환 (별도 PR, 검증 후)

- IWTC `IWTC_TRAFFIC_API_URL`을 `http://web-analytics.web-analytics.svc.cluster.local/api/traffic/iwtc`로 변경한다. 기존 IWTC 검증 로직이 `/api/traffic/iwtc` 경로를 요구한다. 게임 백엔드와 게임 DB는 변경하지 않는다.
- ddongmy-os의 기존 통계 소비자와 route가 모두 새 `/api/traffic/main`을 읽도록 수정한다. 직접 호출 중인 기존 Cloudflare 집계 함수가 있다면 함께 교체한다. 이전 API 경로는 필요시 호환 프록시로 잠시 남긴다.
- 둘 다 전환하고 실제 응답 확인 후 이전 GET 쓰기 경로 및 기존 `site-traffic-finalizer`를 GitOps에서 비활성화한다. 이전 백필 Job이 실행 중인지도 확인한다. 단순히 CronJob만 정지하면 구 GET API의 쓰기가 계속될 수 있다.
- 구 쓰기가 완전히 멈춘 시점의 원본 변경분을 `npm run import:legacy -- catch-up`으로 다시 이관한다. 최신 관측 보호 조건 때문에 새로 수집된 값을 구 값으로 되돌리지 않는다. 중복 누적은 하지 않는다. 일별 기록과 누락·합계, API 응답, CronJob 실행을 검증한다. 기존 DB·코드는 안정화 전 삭제하지 않는다.

### 6. 롤백·백업

기존 DB에 대한 백업과 원본 접근은 보존한다. 전환 후 문제가 생기면 신규 수집기를 정지하고 신규 DB의 전환 이후 일별 값을 기존 저장소에 역이관(동일 identity + 최신 관측 조건 UPSERT, 사전 백업과 행 비교)한 뒤 이전 앱 이미지·환경변수·CronJob을 복원한다. 역이관은 실제 DB 상태와 원본 권한 확인 후 별도 SQL/작업으로 수행해야 하며 이 패키지에는 자동 롤백 스크립트가 없다. 단순히 old URL로 복귀하면 전환 이후의 최신 통계가 빠질 수 있다. 새로운 DB를 기존 R2 dump/restore 대상에 포함하고 실제 복원 테스트를 한다. 구 RUM 기록은 이관·장애 검증·백업 완료 후에도 보존 기간 결정 전 삭제하지 않는다.

## 백업, 알림 및 전환 기록

- DB는 기존 `postgres.database.svc.cluster.local:5432`를 사용한다. 백업 설정의 소유 저장소는 [home-infra](https://github.com/dongmin3891/home-infra/pull/1)다. 신규 DB 생성·이관 후 백업 변경을 반영하고, R2에 업로드된 정확한 UTC 타임스탬프로 PR의 복원 Job을 실행한다. 로그에서 SHA-256, 실제 pg_restore, 두 사이트의 일별 연속성과 읽기·쓰기 권한 및 합계를 확인한다. 원본 DB와 복구용 Pod는 별개다.
- 기존 홈서버의 5분 Pod 감시와 `monitoring/telegram-monitor` 계정을 사용한다. `k8s/monitor.yaml`은 이번 네임스페이스에서 필요한 읽기 권한을 추가한다. 운영 스케줄 활성화 후 Linux 호스트에서 기존 Telegram 발송 명령(본문 한 인수를 받는 실행파일 또는 어댑터)을 `TELEGRAM_SEND`에 지정해 `ops/check-health.sh`를 기존 5분 cron에 등록한다. 같은 sender에 설정된 수신자를 사용한다. 정상 → 장애 → 정상으로 전이할 때만 발송하고 전송 실패 시 다음 실행에서 재시도한다. 실제 발송 경로와 수신 여부는 호스트에서 확인한다.
- 점검 항목은 API 2개 사이트의 데이터 갱신 지연·누적 누락, 수집/보정 Job의 마지막 성공 시각, metrics-server가 보고하는 API Pod의 CPU(225m)·메모리(115Mi)다. API에는 250m/128Mi, Job에는 250m/256Mi 상한이 있다. 짧은 수집 Job의 피크는 5분 스냅샷에서 빠질 수 있어 Job 종료 상태와 기존 Pod 장애 알림도 확인한다.
- [IWTC 전환 PR](https://github.com/dongmin3891/iwtc-frontend-new/pull/2), [메인 전환 PR](https://github.com/dongmin3891/ddongmy-os/pull/6). 순서대로 적용하고 각 공개 응답을 확인한다. 메인의 호환 경로도 읽기 전용으로 전환한 뒤 구 finalizer와 진행 중인 작업까지 확인하고 마지막 catch-up을 실행한다. 구 테이블과 백업은 보존한다.
