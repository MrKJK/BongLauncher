"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { applyMapResets } = require("../src/map-reset.cjs");

(async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "map-reset-"));
  const mm = path.join(game, "xaero", "minimap", "Multiplayer_bongbongli.kr");
  const wm = path.join(game, "xaero", "world-map", "Multiplayer_bongbongli.kr");
  const other = path.join(game, "xaero", "minimap", "Multiplayer_other");
  fs.mkdirSync(path.join(mm, "dim%0"), { recursive: true });
  fs.writeFileSync(path.join(mm, "config.txt"), "mm-settings");
  fs.writeFileSync(path.join(mm, "dim%0", "waypoints.txt"), "wp");
  fs.mkdirSync(path.join(wm, "null"), { recursive: true });
  fs.writeFileSync(path.join(wm, "server_config.txt"), "wm-settings");
  fs.writeFileSync(path.join(wm, "null", "dimension_config.txt"), "dim");
  fs.writeFileSync(path.join(wm, "null", "0_0.zip"), "tiles");
  fs.mkdirSync(other, { recursive: true });
  const reset = { id: "test-1", server: "Multiplayer_bongbongli.kr" };

  // 다른 계정만 대상이면 건드리지 않는다
  assert.deepStrictEqual(await applyMapResets(game, [{ ...reset, accounts: ["someone"] }], { name: "me", id: "x" }), []);
  assert.ok(fs.existsSync(path.join(mm, "dim%0", "waypoints.txt")));

  assert.deepStrictEqual(await applyMapResets(game, [{ ...reset, accounts: ["ME"] }], { name: "me", id: "x" }), ["test-1"]);
  assert.ok(!fs.existsSync(path.join(mm, "dim%0")), "웨이포인트가 지워져야 한다");
  assert.strictEqual(fs.readFileSync(path.join(mm, "config.txt"), "utf8"), "mm-settings");
  assert.ok(!fs.existsSync(path.join(wm, "null", "0_0.zip")), "탐험 지도가 지워져야 한다");
  assert.strictEqual(fs.readFileSync(path.join(wm, "null", "dimension_config.txt"), "utf8"), "dim");
  const backup = path.join(game, "xaero-backups", "test-1");
  assert.strictEqual(fs.readFileSync(path.join(backup, "minimap", "Multiplayer_bongbongli.kr", "dim%0", "waypoints.txt"), "utf8"), "wp");
  assert.ok(fs.existsSync(path.join(backup, "world-map", "Multiplayer_bongbongli.kr", "null", "0_0.zip")));
  assert.ok(fs.existsSync(other), "다른 서버 기록은 그대로");

  // 두 번째는 하지 않는다
  fs.writeFileSync(path.join(mm, "new.txt"), "new");
  assert.deepStrictEqual(await applyMapResets(game, [reset], { name: "me" }), []);
  assert.ok(fs.existsSync(path.join(mm, "new.txt")));

  // 예전 모드가 남긴 완료 표시가 있으면 하지 않는다
  fs.writeFileSync(path.join(game, ".launcher", "old.done"), "");
  assert.deepStrictEqual(await applyMapResets(game, [{ id: "old", server: "Multiplayer_bongbongli.kr" }], null), []);

  // 지도 기록이 없는 새 설치도 완료로 표시
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "map-reset-empty-"));
  assert.deepStrictEqual(await applyMapResets(empty, [reset], null), ["test-1"]);
  assert.ok(fs.existsSync(path.join(empty, ".launcher", "test-1.done")));

  // 이상한 id 는 무시
  assert.deepStrictEqual(await applyMapResets(game, [{ id: "../x", server: "a" }], null), []);
  console.log("map-reset ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
