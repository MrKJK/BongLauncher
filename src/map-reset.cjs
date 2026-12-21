"use strict";

// 런처 설정(distribution.mapResets)에 적힌 Xaero 미니맵·월드맵 기록을 게임 폴더마다 한 번 백업한 뒤 초기화한다.
// 완료 표시(game/.launcher/<id>.done)는 예전 bong-map-reset 모드와 같아서, 모드로 이미 초기화된 설치는 다시 하지 않는다.
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

const SETTINGS = { minimap: "config.txt", "world-map": "server_config.txt" };

async function stat(p) {
  try {
    return await fsp.lstat(p);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function isDir(p) {
  const s = await stat(p);
  if (!s) return false;
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error(`폴더가 아닙니다: ${p}`);
  return true;
}

async function copyIfFile(from, toDir, name) {
  const s = await stat(path.join(from, name));
  if (!s || !s.isFile()) return;
  await fsp.mkdir(toDir, { recursive: true });
  await fsp.copyFile(path.join(from, name), path.join(toDir, name));
}

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(id);
}

function appliesTo(reset, account) {
  const list = Array.isArray(reset.accounts) ? reset.accounts : [];
  if (list.length === 0) return true;
  if (!account) return false;
  const name = String(account.name || "").toLowerCase();
  const id = String(account.id || "").replace(/-/g, "").toLowerCase();
  return list.some((v) => {
    const s = String(v).toLowerCase();
    return s === name || s.replace(/-/g, "") === id;
  });
}

/** 한 번의 초기화. 이미 했으면 false */
async function runOne(game, reset, log) {
  const launcher = path.join(game, ".launcher");
  await fsp.mkdir(launcher, { recursive: true });
  const done = path.join(launcher, `${reset.id}.done`);
  if (await stat(done)) return false;
  const server = String(reset.server || "");
  const xaero = path.join(game, "xaero");
  if (server && (await isDir(xaero))) {
    for (const type of ["minimap", "world-map"]) {
      const base = path.join(xaero, type);
      if (!(await isDir(base))) continue;
      for (const name of await fsp.readdir(base)) {
        if (name.toLowerCase() !== server.toLowerCase()) continue;
        const world = path.join(base, name);
        if (!(await isDir(world))) continue;
        const saved = path.join(game, "xaero-backups", reset.id, type, name);
        // 중간에 멈췄던 경우: 이미 옮긴 백업은 덮어쓰지 않는다
        if (await stat(saved)) continue;
        await fsp.mkdir(path.dirname(saved), { recursive: true });
        await fsp.rename(world, saved);
        await fsp.mkdir(world);
        // 지도 화면 설정은 그대로 둔다
        await copyIfFile(saved, world, SETTINGS[type]);
        if (type === "world-map") {
          for (const dim of await fsp.readdir(saved, { withFileTypes: true })) {
            if (dim.isDirectory()) await copyIfFile(path.join(saved, dim.name), path.join(world, dim.name), "dimension_config.txt");
          }
        }
        if (log) log(`Xaero ${type} 기록을 ${saved} 로 옮기고 초기화했습니다`);
      }
    }
  }
  await fsp.writeFile(done, new Date().toISOString());
  return true;
}

/** 설정의 초기화 목록을 차례로 적용한다. 적용한 id 목록을 돌려준다 */
async function applyMapResets(game, resets, account, log) {
  const applied = [];
  for (const reset of Array.isArray(resets) ? resets : []) {
    if (!reset || !validId(reset.id) || !appliesTo(reset, account)) continue;
    if (await runOne(game, reset, log)) applied.push(reset.id);
  }
  return applied;
}

module.exports = { applyMapResets };
