package com.e2ee.fastucp;

import java.lang.reflect.Method;
import java.util.Map;
import net.minecraftforge.fml.relauncher.IFMLLoadingPlugin;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

@IFMLLoadingPlugin.Name("FastUCP")
@IFMLLoadingPlugin.MCVersion("1.12.2")
@IFMLLoadingPlugin.SortingIndex(Integer.MIN_VALUE)
@IFMLLoadingPlugin.TransformerExclusions({"com.e2ee.fastucp."})
public class FastUcpPlugin implements IFMLLoadingPlugin {
    static final Logger LOG = LogManager.getLogger("FastUCP");
    private static boolean installed;

    static {
        installOnce();
    }

    public FastUcpPlugin() {
        installOnce();
    }

    private static boolean isSupportedJava() {
        String spec = System.getProperty("java.specification.version", "1.8");
        if (spec.startsWith("1.")) {
            return false;
        }
        try {
            return Integer.parseInt(spec) >= 17;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static synchronized void installOnce() {
        if (installed) {
            return;
        }
        installed = true;
        if ("true".equalsIgnoreCase(System.getProperty("fastucp.disable", "false"))) {
            LOG.info("Disabled via -Dfastucp.disable=true");
            return;
        }
        if (!isSupportedJava()) {
            LOG.info("Java {} detected (cleanroom-relauncher pre-boot); FastUCP will activate after Cleanroom relaunch.",
                System.getProperty("java.version", "?"));
            return;
        }
        try {
            Class<?> installer = Class.forName("com.e2ee.fastucp.FastUcpInstaller", true, FastUcpPlugin.class.getClassLoader());
            Method install = installer.getDeclaredMethod("install");
            install.setAccessible(true);
            install.invoke(null);
        } catch (Throwable t) {
            LOG.error("Failed to install FastURLClassPath; continuing with stock URLClassPath", t);
        }
    }

    @Override
    public String[] getASMTransformerClass() {
        return new String[0];
    }

    @Override
    public String getModContainerClass() {
        return null;
    }

    @Override
    public String getSetupClass() {
        return null;
    }

    @Override
    public void injectData(Map<String, Object> data) {
    }

    @Override
    public String getAccessTransformerClass() {
        return null;
    }
}
