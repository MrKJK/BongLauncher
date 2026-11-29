const assert = require("assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const vm = require("vm");
const installer = require("@xmcl/installer");

async function main() {
  const source = await fsp.readFile(path.join(__dirname, "../src/main.cjs"), "utf8");
  const start = source.indexOf("async function installGameWithDispatcher(");
  const end = source.indexOf("\nasync function ensureLaunchDependencies(", start);
  assert.ok(start >= 0 && end > start);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bonglauncher-fabric-"));
  const game = path.join(root, "game");
  const config = { minecraft: { version: "26.3", loader: "fabric", loaderVersion: "0.20.1" } };
  const urls = [];
  const officialProfile = {
    id: "fabric-loader-0.20.1-26.3",
    inheritsFrom: "26.3",
    mainClass: "net.fabricmc.loader.impl.launch.knot.KnotClient",
    libraries: [{ name: "net.fabricmc:fabric-loader:0.20.1", url: "https://maven.fabricmc.net/" }],
    arguments: { game: [], jvm: ["-DFabricMcEmu= net.minecraft.client.main.Main "] }
  };
  const fakeFetch = async (url) => {
    urls.push(String(url));
    assert.equal(String(url), "https://meta.fabricmc.net/v2/versions/loader/26.3/0.20.1/profile/json");
    return { ok: true, json: async () => structuredClone(officialProfile) };
  };
  const context = vm.createContext({
    require: (name) => {
      assert.equal(name, "@xmcl/installer");
      return {
        ...installer,
        getVersionList: async () => ({ versions: [{ id: "26.3" }] }),
        install: async () => {},
        getLoaderArtifactListFor: async () => [{
          loader: { version: "0.20.1", stable: true },
          intermediary: { version: "0.0.0", maven: "net.fabricmc:intermediary:0.0.0" }
        }],
        installFabricByLoaderArtifact: () => { throw new Error("Legacy Fabric installer must not be used"); }
      };
    },
    config, paths: { root, game }, path,
    createGameDownloadOptions: () => ({ fetch: fakeFetch }),
    retryOperation: async (_label, operation) => operation(),
    removeEmptyFiles: async () => {},
    sendProgress: () => {},
    writeJson: async (file, value) => fsp.writeFile(file, JSON.stringify(value)),
  });
  try {
    vm.runInContext(source.slice(start, end), context);
    const id = await context.installGameWithDispatcher("unused-java", {});
    assert.equal(id, "26.3-fabric0.20.1");
    assert.equal(urls.length, 1);
    const profile = JSON.parse(await fsp.readFile(path.join(game, "versions", id, id + ".json"), "utf8"));
    assert.equal(profile.inheritsFrom, "26.3");
    assert.deepEqual(profile.arguments, officialProfile.arguments);
    assert.deepEqual(profile.libraries, officialProfile.libraries);
    const saved = JSON.parse(await fsp.readFile(path.join(root, "installed-profile.json"), "utf8"));
    assert.equal(saved.launchVersion, id);

    const predicateStart = source.indexOf("const expectedProfile = installed");
    const predicateEnd = source.indexOf(";", predicateStart);
    assert.ok(predicateStart >= 0 && predicateEnd > predicateStart);
    const predicate = source.slice(predicateStart, predicateEnd + 1);
    const isCurrent = (installed) => vm.runInNewContext(
      predicate + "\nBoolean(expectedProfile)", { installed, config }
    );
    assert.equal(isCurrent(saved), true);
    assert.equal(isCurrent({ ...saved, launchVersion: "0.0.0-fabric0.20.1" }), false);
    assert.equal(isCurrent({ ...saved, launchVersion: undefined }), false);
    assert.equal(isCurrent({ ...saved, minecraftVersion: "1.21.4" }), false);
    assert.equal(isCurrent({ ...saved, loaderVersion: "0.19.3" }), false);
    assert.equal(isCurrent(null), false);
    console.log("Fabric profile installation and stale-profile regression checks passed.");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
