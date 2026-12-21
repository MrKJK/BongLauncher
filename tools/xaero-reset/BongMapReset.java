package kr.bongbongli.mapreset;

import java.io.IOException;
import java.nio.file.Path;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.fml.common.Mod;
import net.neoforged.fml.loading.FMLPaths;

@Mod(value = "bong_map_reset", dist = Dist.CLIENT)
public final class BongMapReset {
    public BongMapReset() {
        try {
            MapArchive.run(FMLPaths.GAMEDIR.get(), System.getProperty("servercraft.session"));
        } catch (IOException | RuntimeException e) {
            System.getLogger("bong_map_reset").log(System.Logger.Level.WARNING,
                    "Could not finish the Xaero backup. Will retry at next start.", e);
        }
    }
}
