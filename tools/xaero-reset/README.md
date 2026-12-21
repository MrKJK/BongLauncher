# 봉봉리 Xaero 기록 1회 초기화

> 더 이상 쓰지 않는다 (2026-12-21). 런처 설정 `distribution.mapResets` 와 `src/map-reset.cjs` 가 같은 일을 하고, 완료 표시도 같은 파일을 쓴다.

런처가 `pack/mods/bong-map-reset-1.0.0.jar`를 동기화한다. NeoForge 클라이언트가 시작할 때 봉봉리 런처의 세션 경로가 맞는지 확인한다. 계정별로 나누지 않고 게임 폴더마다 한 번만 처리한다.

- 대상은 `game/xaero/{minimap,world-map}/Multiplayer_bongbongli.kr`이다.
- `game/xaero-backups/bongbongli-20261221/` 아래에 동일한 구조로 옮기고 서버별 설정과 차원별 설정을 복사해 둔다.
- 기존 기록이 없는 경우에도 `game/.launcher/bongbongli-20261221.done`을 만든다. 파일을 삭제하거나 코드의 ID를 변경하지 않는다.
- 이미 백업이 있는 경로는 다시 옮기지 않는다. 실행에 실패하면 다음 시작 시 미처리 경로만 다시 시도한다.

복구할 때는 게임과 런처를 종료하고, 새 기록 폴더를 별도 위치에 보관한 뒤 백업의 해당 서버 폴더를 원래 위치에 복사한다. 완료 표시는 유지한다.

Windows에서 Java 21과 런처의 NeoForge 21.1.268 라이브러리로 빌드하려면 저장소 루트에서 `./tools/xaero-reset/build.ps1`을 실행한다. 이 스크립트는 임시 폴더에서 테스트를 통과한 JAR만 배포 폴더에 넣는다. 오래 접속하지 않은 사용자도 적용받도록 모드팩에 유지한다.
