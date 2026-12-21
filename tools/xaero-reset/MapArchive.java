package kr.bongbongli.mapreset;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.List;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;
import static java.nio.file.StandardOpenOption.*;

final class MapArchive {
    // Keep the same id for the lifetime of this reset, including rebuilds.
    static final String ID = "bongbongli-20261221";
    static final String SERVER = "Multiplayer_bongbongli.kr";

    static void run(Path root, String session) throws IOException {
        Path game = root.toAbsolutePath().normalize();
        Path launcher = game.resolve(".launcher");
        Path expected = launcher.resolve("session.json");
        if (session == null || !Path.of(session).toAbsolutePath().normalize().equals(expected)
                || !directory(launcher) || !Files.isRegularFile(expected, NOFOLLOW_LINKS)) return;
        Path done = launcher.resolve(ID + ".done");
        if (Files.exists(done, NOFOLLOW_LINKS)) return;
        try (FileChannel file = FileChannel.open(launcher.resolve(ID + ".lock"), CREATE, WRITE, NOFOLLOW_LINKS);
             var lock = file.tryLock()) {
            if (lock == null || Files.exists(done, NOFOLLOW_LINKS)) return;
            Path xaero = game.resolve("xaero");
            if (directory(xaero)) {
                for (String type : List.of("minimap", "world-map")) {
                    Path base = xaero.resolve(type);
                    if (!directory(base)) continue;
                    try (var worlds = Files.newDirectoryStream(base,
                            p -> SERVER.equalsIgnoreCase(p.getFileName().toString()))) {
                        for (Path world : worlds) {
                            if (directory(world)) archive(game, type, world);
                        }
                    }
                }
            }
            // A new installation with no maps must also be marked complete.
            Files.createFile(done);
        }
    }

    private static void archive(Path game, String type, Path world) throws IOException {
        Path backups = ensure(game.resolve("xaero-backups"));
        Path run = ensure(backups.resolve(ID));
        Path saved = ensure(run.resolve(type)).resolve(world.getFileName());
        // An interrupted run may already have archived this server. Never replace its backup.
        if (directory(saved)) return;
        Files.move(world, saved, StandardCopyOption.ATOMIC_MOVE);
        Files.createDirectory(world);
        copySettings(saved, world, type.equals("minimap") ? "config.txt" : "server_config.txt");
        if (type.equals("world-map")) {
            try (var dimensions = Files.newDirectoryStream(saved)) {
                for (Path dimension : dimensions) {
                    if (Files.isDirectory(dimension, NOFOLLOW_LINKS)) {
                        copySettings(dimension, world.resolve(dimension.getFileName()), "dimension_config.txt");
                    }
                }
            }
        }
        System.getLogger("bong_map_reset").log(System.Logger.Level.INFO, "Archived Xaero data in " + saved);
    }

    private static void copySettings(Path from, Path to, String name) throws IOException {
        Path source = from.resolve(name);
        if (Files.isRegularFile(source, NOFOLLOW_LINKS)) {
            Files.copy(source, ensure(to).resolve(name), NOFOLLOW_LINKS);
        }
    }

    private static Path ensure(Path path) throws IOException {
        if (!directory(path)) Files.createDirectory(path);
        return path;
    }

    // Only a missing path is empty. Access failures must not silently complete the reset.
    private static boolean directory(Path path) throws IOException {
        try {
            var attrs = Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW_LINKS);
            if (!attrs.isDirectory() || attrs.isOther() || attrs.isSymbolicLink())
                throw new IOException("Expected a real directory: " + path);
            return true;
        } catch (NoSuchFileException missing) {
            return false;
        }
    }
}
