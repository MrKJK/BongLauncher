package kr.bongbongli.mapreset;

import java.nio.file.*;
import java.io.IOException;
import java.util.List;

public class MapArchiveTest {
    private static Path write(Path file, String contents) throws IOException {
        Files.createDirectories(file.getParent());
        return Files.writeString(file, contents);
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static String session(Path game) throws IOException {
        return write(game.resolve(".launcher/session.json"), "{}").toString();
    }

    public static void main(String[] args) throws Exception {
        Path root = Files.createTempDirectory(Path.of("out"), "xaero-").toAbsolutePath();
        Path game = root.resolve("테스트 game");
        String session = session(game);
        Path xaero = game.resolve("xaero");
        Path backup = game.resolve("xaero-backups").resolve(MapArchive.ID);
        String server = MapArchive.SERVER;
        List<String> data = List.of("minimap/" + server + "/dim%0/mw$default_1.txt",
                "minimap/" + server + "/dim%-1/mw$default_1.txt",
                "world-map/" + server + "/null/mw$default/0_-1.zip",
                "world-map/" + server + "/DIM-1/mw$123/cache_1/-1_-1.xwmc",
                "world-map/" + server + "/DIM1/mw$123/1_2.zip",
                "world-map/" + server + "/cobblemonraiddens$raid_dimension/mw$123/.lock");
        List<String> preserved = List.of("minimap/" + server + "/config.txt",
                "world-map/" + server + "/server_config.txt",
                "world-map/" + server + "/null/dimension_config.txt",
                "minimap/Multiplayer_localhost/dim%0/mw$default_1.txt",
                "world-map/Multiplayer_bongbongli.kr.example/null/mw$default/1_1.zip",
                "world-map/새로운 세계/null/mw$default/1_1.zip",
                "minimap/backup/old.zip");
        for (String name : data) write(xaero.resolve(name), "old");
        for (String name : preserved) write(xaero.resolve(name), "keep");
        MapArchive.run(game, null);
        MapArchive.run(game, session(root.resolve("other")));
        check(!Files.exists(backup), "unrelated launch");
        MapArchive.run(game, session);
        for (String name : data) {
            check(!Files.exists(xaero.resolve(name)), "not reset: " + name);
            check(Files.readString(backup.resolve(name)).equals("old"), "not archived");
            write(xaero.resolve(name), "new");
        }
        MapArchive.run(game, session);
        for (String name : data) {
            check(Files.readString(xaero.resolve(name)).equals("new"), "repeat reset");
            check(Files.readString(backup.resolve(name)).equals("old"), "overwrote archive");
        }
        for (String name : preserved) check(Files.readString(xaero.resolve(name)).equals("keep"), name);

        Path fresh = root.resolve("fresh");
        MapArchive.run(fresh, session(fresh));
        Path first = write(fresh.resolve("xaero").resolve(data.getFirst()), "first");
        MapArchive.run(fresh, session(fresh));
        check(Files.readString(first).equals("first"), "reset on second launch");

        Path interrupted = root.resolve("interrupted");
        Path maps = interrupted.resolve("xaero");
        Path waypoint = write(maps.resolve(data.getFirst()), "before");
        Path obstacle = write(maps.resolve("world-map"), "file");
        try {
            MapArchive.run(interrupted, session(interrupted));
            throw new AssertionError("blocked map marked done");
        } catch (IOException expected) {
            check(!Files.exists(waypoint), "first archive did not run");
        }
        Files.move(obstacle, interrupted.resolve("obstacle"));
        write(waypoint, "after");
        Path map = write(maps.resolve(data.getLast()), "old map");
        MapArchive.run(interrupted, session(interrupted));
        check(Files.readString(waypoint).equals("after") && !Files.exists(map), "unsafe retry");
        System.out.println("Xaero archive checks passed");
    }
}
