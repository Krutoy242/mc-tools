package fastucp;

import java.util.Map;
import net.minecraftforge.fml.relauncher.IFMLLoadingPlugin;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

// Java 8 shim: cleanroom-relauncher pre-boot loads FMLCorePlugin.
@IFMLLoadingPlugin.Name("FastUCP")
@IFMLLoadingPlugin.MCVersion("1.12.2")
@IFMLLoadingPlugin.SortingIndex(Integer.MIN_VALUE)
@IFMLLoadingPlugin.TransformerExclusions({"fastucp."})
public class FastUcpPlugin implements IFMLLoadingPlugin {
    static final Logger LOG = LogManager.getLogger("FastUCP");

    static {
        try {
            String spec = System.getProperty("java.specification.version", "1.8");
            if (!spec.startsWith("1.") && Integer.parseInt(spec) >= 25) {
                ClassLoader cl = FastUcpPlugin.class.getClassLoader();
                // Only open jdk.internal.loader; avoid opening all boot modules.
                Class.forName("net.lenni0451.reflect.Modules", true, cl)
                    .getMethod("openModule", Class.class, String.class)
                    .invoke(null, Object.class, "jdk.internal.loader");
                Class.forName("fastucp.FastURLClassPath", true, cl)
                    .getDeclaredMethod("install").invoke(null);
            }
        } catch (Throwable t) {
            LOG.error("Failed to install FastURLClassPath; using stock URLClassPath", t);
        }
    }

    @Override public String[] getASMTransformerClass() { return new String[0]; }
    @Override public String getModContainerClass() { return null; }
    @Override public String getSetupClass() { return null; }
    @Override public void injectData(Map<String, Object> data) {}
    @Override public String getAccessTransformerClass() { return null; }
}
