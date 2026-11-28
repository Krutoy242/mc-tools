package com.e2ee.agent;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.stream.JsonReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.StringReader;
import java.io.StringWriter;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.minecraftforge.fml.common.Loader;

/**
 * Live ZenUtils / CraftTweaker / MixinZS / #modloaded validator.
 * Runs inside the live Minecraft JVM without restarting:
 *   1. Validates #modloaded preprocessor placement, separators, and modids.
 *   2. Triggers ZenUtilsTweaker syntax compilation (without corrupting live state)
 *      and verifies every emitted class byte[] with ASM CheckClassAdapter +
 *      throwaway ClassLoader linking (catching VerifyError/NoSuchMethodError/etc.
 *      without running <clinit>).
 *   3. Statically validates #loader mixin targets, JSON blocks, methods, fields,
 *      and @At target descriptors against live bytecode via ASM ClassReader.
 */
final class ZsCheck {
    private ZsCheck() {
    }

    private static final Pattern MODLOADED_RE = Pattern.compile("^\\s*#modloaded\\b(.*)$");
    private static final Pattern LOADER_MIXIN_RE = Pattern.compile("^\\s*#loader\\s+.*\\bmixin\\b", Pattern.MULTILINE);
    private static final Pattern ZENCLASS_RE = Pattern.compile("^\\s*zenClass\\s+(\\w+)");
    private static final Pattern FN_OR_FIELD_RE = Pattern.compile("^\\s*(?:(?:public|private|static|override)\\s+)*(?:function|val|var)\\s+(\\w+)");
    private static final Pattern CT_LOC_RE = Pattern.compile("^([^:>]+):(\\d+)\\s*>\\s*(.*)$");

    static JsonObject run(final String loaderFilter, final boolean checkMixins, final boolean checkModloaded) throws Exception {
        if (!Loader.isModLoaded("crafttweaker") || !Loader.isModLoaded("zenutils")) {
            return SocketServer.err("crafttweaker and zenutils must be loaded");
        }
        JsonObject out = SocketServer.ok();
        JsonArray errors = new JsonArray();
        JsonArray warnings = new JsonArray();
        File scriptsDir = new File(Mc.gameDirSafe(), "scripts");
        List<File> zsFiles = new ArrayList<File>();
        collectZsFiles(scriptsDir, zsFiles);

        boolean wantMixins = checkMixins && (loaderFilter == null || loaderFilter.isEmpty()
            || "all".equalsIgnoreCase(loaderFilter) || "mixin".equalsIgnoreCase(loaderFilter));
        if (checkModloaded) {
            validateModloaded(scriptsDir, zsFiles, loaderFilter, errors, warnings);
        }
        int mixinScriptsChecked = wantMixins ? validateMixins(scriptsDir, zsFiles, errors, warnings) : 0;

        JsonObject syntaxStats = runLiveSyntaxAndBytecodeCheck(loaderFilter, errors, warnings);
        syntaxStats.addProperty("mixinScriptsChecked", mixinScriptsChecked);

        out.add("syntax", syntaxStats);
        out.add("errors", errors);
        out.add("warnings", warnings);
        out.addProperty("errorCount", errors.size());
        out.addProperty("warningCount", warnings.size());
        out.addProperty("filesScanned", zsFiles.size());
        if (errors.size() > 0) {
            out.addProperty("ok", false);
        }
        JsonObject summary = new JsonObject();
        summary.addProperty("ok", errors.size() == 0);
        summary.addProperty("filesScanned", zsFiles.size());
        summary.addProperty("errorCount", errors.size());
        summary.addProperty("warningCount", warnings.size());
        summary.add("syntax", syntaxStats);
        AgentLog.log("zscheck", summary);
        return out;
    }

    private static void collectZsFiles(File dir, List<File> out) {
        if (dir == null || !dir.isDirectory()) {
            return;
        }
        File[] list = dir.listFiles();
        if (list == null) {
            return;
        }
        for (int i = 0; i < list.length; i++) {
            File f = list[i];
            if (f.isDirectory()) {
                collectZsFiles(f, out);
            } else if (f.getName().endsWith(".zs")) {
                out.add(f);
            }
        }
    }

    private static String relPath(File root, File f) {
        String r = root.getAbsolutePath().replace('\\', '/');
        String p = f.getAbsolutePath().replace('\\', '/');
        return p.startsWith(r + "/") ? "scripts/" + p.substring(r.length() + 1) : p;
    }

    private static boolean readFastScriptLoading() {
        try {
            Class<?> cfg = Class.forName("youyihj.zenutils.impl.core.Configuration");
            return cfg.getField("fastScriptLoading").getBoolean(null);
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static String readFieldOrGetter(Object obj, String field, String getter, String fallback) {
        if (obj == null) {
            return fallback;
        }
        try {
            Field f = obj.getClass().getDeclaredField(field);
            f.setAccessible(true);
            Object v = f.get(obj);
            if (v != null) {
                return String.valueOf(v);
            }
        } catch (Throwable ignored) {
        }
        try {
            Object v = obj.getClass().getMethod(getter).invoke(obj);
            if (v != null) {
                return String.valueOf(v);
            }
        } catch (Throwable ignored) {
        }
        return fallback;
    }

    private static int readIntFieldOrGetter(Object obj, String field, String getter, int fallback) {
        if (obj == null) {
            return fallback;
        }
        try {
            Field f = obj.getClass().getDeclaredField(field);
            f.setAccessible(true);
            Object v = f.get(obj);
            if (v instanceof Number) {
                return ((Number) v).intValue();
            }
        } catch (Throwable ignored) {
        }
        try {
            Object v = obj.getClass().getMethod(getter).invoke(obj);
            if (v instanceof Number) {
                return ((Number) v).intValue();
            }
        } catch (Throwable ignored) {
        }
        return fallback;
    }

    private static int jsonBraceBalance(String s) {
        char quote = 0;
        boolean escaped = false;
        int depth = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (quote != 0) {
                if (escaped) {
                    escaped = false;
                } else if (c == '\\') {
                    escaped = true;
                } else if (c == quote) {
                    quote = 0;
                }
                continue;
            }
            if (c == '\'' || c == '"') {
                quote = c;
            } else if (c == '{') {
                depth++;
            } else if (c == '}') {
                depth--;
            }
        }
        return depth;
    }

    private static Class<?> findRuntimeClass(ClassLoader cl, String dotOrSlash) {
        String dotName = dotOrSlash.replace('/', '.');
        try {
            return Class.forName(dotName, false, cl);
        } catch (Throwable ignored) {
        }
        try {
            Class<?> launchCls = Class.forName("net.minecraft.launchwrapper.Launch");
            ClassLoader lcl = (ClassLoader) launchCls.getField("classLoader").get(null);
            if (lcl != null) {
                return Class.forName(dotName, false, lcl);
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static void addDiag(JsonArray arr, String kind, String file, int line, String msg) {
        JsonObject o = new JsonObject();
        o.addProperty("kind", kind);
        o.addProperty("file", file);
        if (line > 0) {
            o.addProperty("line", line);
        }
        o.addProperty("message", msg);
        arr.add(o);
    }

    // ── 1. #modloaded syntax, header position & modid validation ─────────────

    private static List<String> scriptLoaders(List<String> lines) {
        List<String> out = new ArrayList<String>();
        boolean inBlockComment = false;
        for (int i = 0; i < lines.size(); i++) {
            String t = lines.get(i).trim();
            if (inBlockComment) {
                if (t.contains("*/")) {
                    inBlockComment = false;
                }
                continue;
            }
            if (t.startsWith("/*")) {
                if (!t.contains("*/")) {
                    inBlockComment = true;
                }
                continue;
            }
            if (t.isEmpty() || t.startsWith("//")) {
                continue;
            }
            if (!t.startsWith("#")) {
                break;
            }
            if (t.startsWith("#loader")) {
                String rest = t.substring(7).trim();
                for (String tok : rest.split("[\\s,]+")) {
                    if (!tok.isEmpty()) {
                        out.add(tok);
                    }
                }
            }
        }
        if (out.isEmpty()) {
            out.add("crafttweaker");
        }
        return out;
    }

    private static boolean matchesLoaderFilter(List<String> lines, String loaderFilter) {
        if (loaderFilter == null || loaderFilter.isEmpty() || "all".equalsIgnoreCase(loaderFilter)) {
            return true;
        }
        List<String> loaders = scriptLoaders(lines);
        for (int i = 0; i < loaders.size(); i++) {
            if (loaderFilter.equalsIgnoreCase(loaders.get(i))) {
                return true;
            }
        }
        return false;
    }

    private static void validateModloaded(File scriptsDir, List<File> files, String loaderFilter, JsonArray errors, JsonArray warnings) {
        boolean fastLoading = readFastScriptLoading();
        Set<String> indexedMods = new HashSet<String>();
        try {
            indexedMods.addAll(Loader.instance().getIndexedModList().keySet());
        } catch (Throwable ignored) {
        }
        // Always include forge / minecraft / FML virtual modids.
        indexedMods.add("minecraft");
        indexedMods.add("mcp");
        indexedMods.add("FML");
        indexedMods.add("forge");

        for (int fi = 0; fi < files.size(); fi++) {
            File f = files.get(fi);
            String rel = relPath(scriptsDir, f);
            try {
                List<String> lines = Files.readAllLines(f.toPath(), StandardCharsets.UTF_8);
                if (!matchesLoaderFilter(lines, loaderFilter)) {
                    continue;
                }
                boolean inHeader = true;
                boolean inBlockComment = false;
                boolean isMixinFile = false;
                for (int li = 0; li < lines.size(); li++) {
                    String line = lines.get(li);
                    String trimmed = line.trim();
                    if (inHeader && LOADER_MIXIN_RE.matcher(trimmed).find()) {
                        isMixinFile = true;
                    }
                    if (inBlockComment) {
                        if (trimmed.contains("*/")) {
                            inBlockComment = false;
                        }
                        continue;
                    }
                    if (trimmed.isEmpty() || trimmed.startsWith("//")) {
                        continue;
                    }
                    if (trimmed.startsWith("/*")) {
                        if (!trimmed.contains("*/")) {
                            inBlockComment = true;
                        }
                        continue;
                    }
                    if (trimmed.startsWith("#")) {
                        Matcher m = MODLOADED_RE.matcher(trimmed);
                        if (m.matches()) {
                            if (fastLoading && !inHeader && !isMixinFile) {
                                addDiag(warnings, "modloaded_position", rel, li + 1,
                                    "#modloaded appears after non-# lines (fastScriptLoading=" + fastLoading + ")");
                            }
                            String argStr = m.group(1).trim();
                            int cmt = argStr.indexOf("//");
                            if (cmt >= 0) {
                                argStr = argStr.substring(0, cmt).trim();
                            }
                            if (argStr.isEmpty()) {
                                addDiag(warnings, "modloaded_empty", rel, li + 1, "#modloaded has no mod ids");
                                continue;
                            }
                            if (argStr.contains(",") || argStr.contains(";")) {
                                addDiag(errors, "modloaded_syntax", rel, li + 1,
                                    "#modloaded must be space-separated, not comma/semicolon-separated: " + trimmed);
                            }
                            String[] tokens = argStr.split("\\s+");
                            for (int ti = 0; ti < tokens.length; ti++) {
                                String tok = tokens[ti].trim();
                                if (tok.isEmpty()) {
                                    continue;
                                }
                                boolean negated = tok.startsWith("!");
                                String modid = negated ? tok.substring(1) : tok;
                                if (modid.isEmpty()) {
                                    addDiag(errors, "modloaded_syntax", rel, li + 1, "bare '!' in #modloaded");
                                } else if (!negated && !indexedMods.contains(modid) && !Loader.isModLoaded(modid)) {
                                    addDiag(warnings, "modloaded_unknown", rel, li + 1,
                                        "modid '" + modid + "' is not currently loaded (disabled or typo?)");
                                }
                            }
                        }
                        continue;
                    }
                    inHeader = false;
                }
            } catch (Throwable t) {
                addDiag(warnings, "io", rel, 0, "failed reading file: " + t.getMessage());
            }
        }
    }

    // ── 2. Live ZenUtilsTweaker compile + CheckClassAdapter + JVM link ───────

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static JsonObject runLiveSyntaxAndBytecodeCheck(
            final String loaderFilter, final JsonArray errors, final JsonArray warnings) throws Exception {
        final Object server = Mc.integratedServerSafe();
        Callable<JsonObject> job = new Callable<JsonObject>() {
            @Override
            public JsonObject call() throws Exception {
                Class<?> ctApi = Class.forName("crafttweaker.CraftTweakerAPI");
                Object tweaker = ctApi.getField("tweaker").get(null);
                Class<?> internalUtils = Class.forName("youyihj.zenutils.impl.util.InternalUtils");
                Class<?> scriptStatusCls = Class.forName("youyihj.zenutils.impl.runtime.ScriptStatus");
                Class<?> suppressCls = Class.forName("crafttweaker.util.SuppressErrorFlag");

                Object prevStatus = internalUtils.getMethod("getScriptStatus").invoke(null);
                Object prevSide = tweaker.getClass().getMethod("getNetworkSide").invoke(tweaker);
                Object syntaxStatus = Enum.valueOf((Class) scriptStatusCls, "SYNTAX");
                Object forcedFlag = Enum.valueOf((Class) suppressCls, "FORCED");
                Object defaultFlag = Enum.valueOf((Class) suppressCls, "DEFAULT");
                Object prevFlag = defaultFlag;
                Field suppressField = null;
                try {
                    for (Field f : ctApi.getDeclaredFields()) {
                        if (f.getType() == suppressCls) {
                            f.setAccessible(true);
                            suppressField = f;
                            Object cur = f.get(null);
                            if (cur != null) {
                                prevFlag = cur;
                            }
                            break;
                        }
                    }
                } catch (Throwable ignored) {
                }

                Class<?> globalReg = Class.forName("crafttweaker.zenscript.GlobalRegistry");
                Object errLogger = globalReg.getMethod("getErrors").invoke(null);
                errLogger.getClass().getMethod("clear").invoke(errLogger);

                File ctLog = new File(Mc.gameDirSafe(), "crafttweaker.log");
                long ctLogStart = ctLog.isFile() ? ctLog.length() : 0L;

                List<String> loadersChecked = new ArrayList<String>();
                int compiledTotal = 0;
                int verifiedTotal = 0;
                ClassLoader parentCl = ctApi.getClassLoader();
                Set<String> seenErrs = new HashSet<String>();
                Set<String> seenExpls = new HashSet<String>();
                Map<String, byte[]> allSyntaxClasses = new LinkedHashMap<String, byte[]>();

                try {
                    try {
                        tweaker.getClass().getMethod("finishSyntaxCommand").invoke(tweaker);
                    } catch (Throwable ignored) {
                    }
                    ctApi.getMethod("setSuppressErrorFlag", suppressCls).invoke(null, forcedFlag);
                    internalUtils.getMethod("setScriptStatus", scriptStatusCls).invoke(null, syntaxStatus);

                    List<Object> loaders = (List<Object>) tweaker.getClass().getMethod("getLoaders").invoke(tweaker);
                    Method loadScript = tweaker.getClass().getMethod("loadScript", boolean.class, Class.forName("crafttweaker.runtime.ScriptLoader"));
                    Field lastEnvField = null;
                    try {
                        lastEnvField = tweaker.getClass().getDeclaredField("lastSyntaxEnvironment");
                        lastEnvField.setAccessible(true);
                    } catch (Throwable ignored) {
                    }

                    boolean singleLoader = loaderFilter != null && !loaderFilter.isEmpty()
                        && !"all".equalsIgnoreCase(loaderFilter);
                    boolean targetExists = !singleLoader;
                    if (singleLoader) {
                        for (int i = 0; i < loaders.size(); i++) {
                            Object loader = loaders.get(i);
                            String mainName = String.valueOf(loader.getClass().getMethod("getMainName").invoke(loader));
                            if (loaderFilter.equalsIgnoreCase(mainName)) {
                                targetExists = true;
                                break;
                            }
                        }
                    }
                    if (!targetExists) {
                        addDiag(errors, "zs_loader", "crafttweaker", 0, "unknown loader: " + loaderFilter);
                    } else {
                        for (int i = 0; i < loaders.size(); i++) {
                            Object loader = loaders.get(i);
                            String mainName = String.valueOf(loader.getClass().getMethod("getMainName").invoke(loader));
                            boolean matches = !singleLoader || loaderFilter.equalsIgnoreCase(mainName);
                            if (singleLoader && matches) {
                                errLogger.getClass().getMethod("clear").invoke(errLogger);
                                ctLogStart = ctLog.isFile() ? ctLog.length() : 0L;
                            }
                            Object prevEnv = lastEnvField != null ? lastEnvField.get(tweaker) : null;
                            // Keep lastSyntaxEnvironment chained across loaders so cross-loader globals/imports resolve just like /ct syntax.
                            loadScript.invoke(tweaker, Boolean.TRUE, loader);
                            Object curEnv = lastEnvField != null ? lastEnvField.get(tweaker) : null;
                            Map<String, byte[]> loaderClasses = new LinkedHashMap<String, byte[]>();
                            collectNewSyntaxClasses(curEnv, prevEnv, loaderClasses);
                            allSyntaxClasses.putAll(loaderClasses);
                            if (!matches) {
                                if (singleLoader) {
                                    errLogger.getClass().getMethod("clear").invoke(errLogger);
                                }
                                continue;
                            }
                            loadersChecked.add(mainName);
                            drainStoredErrors(errLogger, errors, warnings, seenErrs, seenExpls);
                            drainStoredErrors(curEnv, errors, warnings, seenErrs, seenExpls);
                            compiledTotal += loaderClasses.size();
                            verifiedTotal += verifyCompiledBytecode(loaderClasses, allSyntaxClasses, parentCl, errors, warnings);
                            if (singleLoader) {
                                break;
                            }
                        }
                    }
                } finally {
                    try {
                        tweaker.getClass().getMethod("finishSyntaxCommand").invoke(tweaker);
                    } catch (Throwable ignored) {
                    }
                    try {
                        internalUtils.getMethod("setScriptStatus", scriptStatusCls).invoke(null, prevStatus);
                    } catch (Throwable ignored) {
                    }
                    try {
                        ctApi.getMethod("setSuppressErrorFlag", suppressCls).invoke(null, prevFlag);
                        if (suppressField != null) {
                            suppressField.set(null, prevFlag);
                        }
                    } catch (Throwable ignored) {
                    }
                    try {
                        if (prevSide != null) {
                            tweaker.getClass().getMethod("setNetworkSide", Class.forName("crafttweaker.api.network.NetworkSide"))
                                .invoke(tweaker, prevSide);
                        }
                    } catch (Throwable ignored) {
                    }
                }

                if (!loadersChecked.isEmpty()) {
                    // Drain any remaining stored errors not already captured in-loop.
                    drainStoredErrors(errLogger, errors, warnings, seenErrs, seenExpls);

                    // Collect any additional [ERROR]/[FATAL] lines from crafttweaker.log not already reported above.
                    if (ctLog.isFile() && ctLog.length() > ctLogStart) {
                        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(ctLog, "r")) {
                            raf.seek(ctLogStart);
                            byte[] buf = new byte[(int) Math.min(2L * 1024L * 1024L, ctLog.length() - ctLogStart)];
                            raf.readFully(buf);
                            String delta = new String(buf, StandardCharsets.UTF_8);
                            String[] lines = delta.split("\\r?\\n");
                            for (int i = 0; i < lines.length; i++) {
                                String l = lines[i].trim();
                                if (l.contains("[ERROR]") || l.contains("[FATAL]")) {
                                    int bracketEnd = l.lastIndexOf(']');
                                    String body = bracketEnd >= 0 ? l.substring(bracketEnd + 1).trim() : l;
                                    int gt = body.indexOf(" > ");
                                    String logExpl = gt >= 0 ? body.substring(gt + 3).trim() : "";
                                    if (!seenErrs.contains(l) && !seenExpls.contains(body)
                                        && (logExpl.isEmpty() || !seenExpls.contains(logExpl))
                                        && seenErrs.add(l)) {
                                        Matcher loc = CT_LOC_RE.matcher(body);
                                        if (loc.matches()) {
                                            addDiag(errors, "ct_log", loc.group(1).trim().replace('\\', '/'),
                                                Integer.parseInt(loc.group(2)), loc.group(3).trim());
                                        } else {
                                            addDiag(errors, "ct_log", "crafttweaker.log", 0, l);
                                        }
                                    }
                                } else if (l.contains("[WARNING]")) {
                                    int bracketEnd = l.lastIndexOf(']');
                                    String body = bracketEnd >= 0 ? l.substring(bracketEnd + 1).trim() : l;
                                    int gt = body.indexOf(" > ");
                                    String logExpl = gt >= 0 ? body.substring(gt + 3).trim() : "";
                                    if (!seenErrs.contains(l) && !seenExpls.contains(body)
                                        && (logExpl.isEmpty() || !seenExpls.contains(logExpl))
                                        && seenErrs.add(l)) {
                                        Matcher loc = CT_LOC_RE.matcher(body);
                                        if (loc.matches()) {
                                            addDiag(warnings, "ct_log", loc.group(1).trim().replace('\\', '/'),
                                                Integer.parseInt(loc.group(2)), loc.group(3).trim());
                                        } else {
                                            addDiag(warnings, "ct_log", "crafttweaker.log", 0, l);
                                        }
                                    }
                                }
                            }
                        } catch (Throwable ignored) {
                        }
                    }
                }

                JsonObject stats = new JsonObject();
                JsonArray lArr = new JsonArray();
                for (int i = 0; i < loadersChecked.size(); i++) {
                    lArr.add(loadersChecked.get(i));
                }
                stats.add("loadersChecked", lArr);
                stats.addProperty("compiledClasses", compiledTotal);
                stats.addProperty("verifiedClasses", verifiedTotal);
                return stats;
            }
        };
        if (server != null) {
            return Mc.syncServer(server, job, 120_000L);
        }
        return Mc.sync(job, 120_000L);
    }

    @SuppressWarnings("unchecked")
    private static void drainStoredErrors(
            Object errLogger, JsonArray errors, JsonArray warnings,
            Set<String> seenErrs, Set<String> seenExpls) {
        if (errLogger == null) {
            return;
        }
        Method getErrors;
        try {
            getErrors = errLogger.getClass().getMethod("getErrors");
        } catch (NoSuchMethodException ignored) {
            return;
        }
        try {
            List<?> storedErrs = (List<?>) getErrors.invoke(errLogger);
            if (storedErrs != null) {
                for (int i = 0; i < storedErrs.size(); i++) {
                    Object se = storedErrs.get(i);
                    String level = readFieldOrGetter(se, "level", "getLevel", "ERROR");
                    if ("INFO".equalsIgnoreCase(level)) {
                        continue;
                    }
                    String file = readFieldOrGetter(se, "fileName", "getFileName", "crafttweaker").replace('\\', '/');
                    int line = readIntFieldOrGetter(se, "line", "getLine", 0);
                    String expl = readFieldOrGetter(se, "explanation", "getExplanation", String.valueOf(se)).trim();
                    if (expl.isEmpty()) {
                        continue;
                    }
                    String dedupKey = level.toUpperCase(java.util.Locale.ROOT) + ":" + file + ":" + line + ":" + expl;
                    if (!seenErrs.add(dedupKey)) {
                        continue;
                    }
                    seenExpls.add(expl);
                    if ("WARNING".equalsIgnoreCase(level) || "WARN".equalsIgnoreCase(level)) {
                        addDiag(warnings, "zs_compile", file, line, expl);
                    } else {
                        addDiag(errors, "zs_compile", file, line, expl);
                    }
                }
            }
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT drainStoredErrors failed: " + t);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static void collectNewSyntaxClasses(Object env, Object stopEnv, Map<String, byte[]> out) {
        try {
            while (env != null && env != stopEnv) {
                Map<String, byte[]> map = (Map<String, byte[]>) env.getClass().getMethod("getClasses").invoke(env);
                if (map != null) {
                    out.putAll(map);
                }
                Field pf = env.getClass().getDeclaredField("parent");
                pf.setAccessible(true);
                env = pf.get(env);
            }
        } catch (Throwable t) {
            AgentMod.LOG.warn("E2EE-AGENT collectNewSyntaxClasses failed: " + t);
        }
    }

    private static final class VerifyingClassLoader extends ClassLoader {
        private final Map<String, byte[]> bytesByDotName = new HashMap<String, byte[]>();
        private final Map<String, Class<?>> defined = new HashMap<String, Class<?>>();

        VerifyingClassLoader(ClassLoader parent, Map<String, byte[]> rawClasses) {
            super(parent);
            for (Map.Entry<String, byte[]> e : rawClasses.entrySet()) {
                String k = e.getKey().replace('/', '.');
                if (k.endsWith(".class")) {
                    k = k.substring(0, k.length() - 6);
                }
                bytesByDotName.put(k, e.getValue());
            }
        }

        @Override
        protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            synchronized (getClassLoadingLock(name)) {
                Class<?> c = defined.get(name);
                if (c == null && bytesByDotName.containsKey(name)) {
                    c = findClass(name);
                }
                if (c != null) {
                    if (resolve) {
                        resolveClass(c);
                    }
                    return c;
                }
            }
            return super.loadClass(name, resolve);
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            Class<?> prev = defined.get(name);
            if (prev != null) {
                return prev;
            }
            byte[] b = bytesByDotName.get(name);
            if (b != null) {
                Class<?> c = defineClass(name, b, 0, b.length);
                defined.put(name, c);
                return c;
            }
            return super.findClass(name);
        }
    }

    private static int verifyCompiledBytecode(
            Map<String, byte[]> classes, Map<String, byte[]> allKnownClasses,
            ClassLoader parentCl, JsonArray errors, JsonArray warnings) {
        if (classes.isEmpty()) {
            return 0;
        }
        int verified = 0;
        VerifyingClassLoader vcl = new VerifyingClassLoader(parentCl, allKnownClasses);

        // Step A: ASM CheckClassAdapter verification (if asm-util is available).
        Class<?> crCls = null;
        Class<?> ccaCls = null;
        Method verifyMethod = null;
        try {
            crCls = Class.forName("org.objectweb.asm.ClassReader");
            ccaCls = Class.forName("org.objectweb.asm.util.CheckClassAdapter");
            for (Method m : ccaCls.getMethods()) {
                Class<?>[] p = m.getParameterTypes();
                if ("verify".equals(m.getName()) && p.length == 4
                    && p[0] == crCls && p[1] == ClassLoader.class && p[2] == boolean.class && p[3] == PrintWriter.class) {
                    verifyMethod = m;
                    break;
                }
            }
        } catch (Throwable ignored) {
        }

        for (Map.Entry<String, byte[]> entry : classes.entrySet()) {
            String dotName = entry.getKey().replace('/', '.');
            if (dotName.endsWith(".class")) {
                dotName = dotName.substring(0, dotName.length() - 6);
            }
            byte[] bytes = entry.getValue();
            if (bytes == null || bytes.length < 16 || dotName.startsWith("any.")
                || (dotName.startsWith("stanhebben.") && dotName.endsWith("Any"))) {
                // Skip Stanhebben/ZenScript built-in Any bridge stubs and empty wrappers.
                continue;
            }
            String displayName = dotName.replace('\\', '/');
            boolean jvmOk = false;

            // Step B: JVM classloader define + link (triggers JVM bytecode verifier without running <clinit>).
            try {
                Class<?> c = Class.forName(dotName, false, vcl);
                c.getDeclaredConstructors();
                c.getDeclaredMethods();
                c.getDeclaredFields();
                verified++;
                jvmOk = true;
            } catch (Throwable t) {
                String detail = t.getClass().getName() + ": " + t.getMessage();
                int bc = detail.indexOf("\n  Bytecode:");
                if (bc > 0) {
                    detail = detail.substring(0, bc);
                }
                if (detail.length() > 600) {
                    detail = detail.substring(0, 600) + "...";
                }
                addDiag(errors, "jvm_verify", displayName, 0, detail);
            }

            if (jvmOk && verifyMethod != null) {
                try {
                    Object cr = crCls.getConstructor(byte[].class).newInstance((Object) bytes);
                    StringWriter sw = new StringWriter();
                    PrintWriter pw = new PrintWriter(sw);
                    verifyMethod.invoke(null, cr, vcl, Boolean.FALSE, pw);
                    pw.flush();
                    String msg = sw.toString().trim();
                    if (!msg.isEmpty()) {
                        addDiag(errors, "asm_verify", displayName, 0, msg.length() > 500 ? msg.substring(0, 500) : msg);
                    }
                } catch (Throwable t) {
                    Throwable cause = t.getCause() != null ? t.getCause() : t;
                    addDiag(warnings, "asm_verify_exc", displayName, 0, String.valueOf(cause));
                }
            }
        }
        return verified;
    }

    // ── 3. Static #loader mixin validation against live bytecode ─────────────

    private static boolean isModloadedActive(List<String> lines) {
        boolean inBlockComment = false;
        for (int i = 0; i < lines.size(); i++) {
            String t = lines.get(i).trim();
            if (inBlockComment) {
                if (t.contains("*/")) {
                    inBlockComment = false;
                }
                continue;
            }
            if (t.startsWith("/*")) {
                if (!t.contains("*/")) {
                    inBlockComment = true;
                }
                continue;
            }
            if (t.isEmpty() || t.startsWith("//")) {
                continue;
            }
            if (!t.startsWith("#")) {
                break;
            }
            Matcher m = MODLOADED_RE.matcher(t);
            if (m.matches()) {
                String argStr = m.group(1).trim();
                int cmt = argStr.indexOf("//");
                if (cmt >= 0) {
                    argStr = argStr.substring(0, cmt).trim();
                }
                if (argStr.isEmpty()) {
                    continue;
                }
                for (String tok : argStr.split("\\s+")) {
                    if (tok.isEmpty()) {
                        continue;
                    }
                    boolean negate = tok.startsWith("!");
                    String modid = negate ? tok.substring(1) : tok;
                    if (modid.isEmpty()) {
                        continue;
                    }
                    boolean loaded = "minecraft".equals(modid) || "mcp".equals(modid)
                        || "forge".equals(modid) || "FML".equals(modid) || Loader.isModLoaded(modid);
                    if (negate ? loaded : !loaded) {
                        return false;
                    }
                }
            }
        }
        return true;
    }

    private static boolean hasTrailingJsonComma(String s) {
        char quote = 0;
        boolean escaped = false;
        boolean sawComma = false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (quote != 0) {
                if (escaped) {
                    escaped = false;
                } else if (c == '\\') {
                    escaped = true;
                } else if (c == quote) {
                    quote = 0;
                }
                continue;
            }
            if (c == '\'' || c == '"') {
                quote = c;
                sawComma = false;
            } else if (c == ',') {
                sawComma = true;
            } else if ((c == '}' || c == ']') && sawComma) {
                return true;
            } else if (!Character.isWhitespace(c)) {
                sawComma = false;
            }
        }
        return false;
    }

    private static int validateMixins(File scriptsDir, List<File> files, JsonArray errors, JsonArray warnings) {
        ClassLoader cl = ZsCheck.class.getClassLoader();
        int mixinFiles = 0;
        for (int fi = 0; fi < files.size(); fi++) {
            File f = files.get(fi);
            String rel = relPath(scriptsDir, f);
            try {
                String content = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                if (!LOADER_MIXIN_RE.matcher(content).find()) {
                    continue;
                }
                List<String> lines = Files.readAllLines(f.toPath(), StandardCharsets.UTF_8);
                if (!isModloadedActive(lines)) {
                    continue;
                }
                mixinFiles++;
                List<String> pendingTargets = new ArrayList<String>();
                List<JsonObject> pendingMemberAnns = new ArrayList<JsonObject>();
                List<String> pendingMemberKinds = new ArrayList<String>();
                List<Integer> pendingMemberLines = new ArrayList<Integer>();
                Map<String, byte[]> targetBytes = new HashMap<String, byte[]>();

                int i = 0;
                boolean inBlockComment = false;
                while (i < lines.size()) {
                    String trimmed = lines.get(i).trim();
                    if (inBlockComment) {
                        if (trimmed.contains("*/")) {
                            inBlockComment = false;
                        }
                        i++;
                        continue;
                    }
                    if (trimmed.startsWith("/*")) {
                        if (!trimmed.contains("*/")) {
                            inBlockComment = true;
                        }
                        i++;
                        continue;
                    }
                    if (trimmed.startsWith("#mixin")) {
                        int startLine = i + 1;
                        String rest = trimmed.substring(6).trim();
                        String annKind = "";
                        String jsonText = "";
                        if (rest.startsWith("{")) {
                            jsonText = rest;
                        } else {
                            int sp = rest.indexOf(' ');
                            int br = rest.indexOf('{');
                            int cut = sp >= 0 && br >= 0 ? Math.min(sp, br) : (sp >= 0 ? sp : br);
                            if (cut >= 0) {
                                annKind = rest.substring(0, cut).trim();
                                jsonText = rest.substring(cut).trim();
                            } else {
                                annKind = rest;
                            }
                        }
                        if (jsonText.isEmpty() && i + 1 < lines.size() && lines.get(i + 1).trim().startsWith("#{")) {
                            StringBuilder sb = new StringBuilder("{");
                            int j = i + 1;
                            String first = lines.get(j).trim().substring(2);
                            sb.append(first).append('\n');
                            boolean closed = first.contains("#}");
                            while (!closed && ++j < lines.size()) {
                                String ml = lines.get(j).trim();
                                if (ml.startsWith("#}")) {
                                    sb.append('}');
                                    closed = true;
                                    break;
                                }
                                if (ml.startsWith("#")) {
                                    ml = ml.substring(1);
                                }
                                if (ml.contains("#}")) {
                                    sb.append(ml.replace("#}", "}")).append('\n');
                                    closed = true;
                                    break;
                                }
                                sb.append(ml).append('\n');
                            }
                            jsonText = sb.toString().replace("#}", "}");
                            i = j;
                        } else if (!jsonText.isEmpty() && jsonBraceBalance(jsonText) > 0) {
                            StringBuilder sb = new StringBuilder(jsonText).append('\n');
                            int j = i;
                            while (j + 1 < lines.size() && jsonBraceBalance(sb.toString()) > 0) {
                                String ml = lines.get(++j).trim();
                                if (ml.startsWith("#{")) {
                                    ml = "{" + ml.substring(2);
                                } else if (ml.startsWith("#}")) {
                                    ml = "}" + ml.substring(2);
                                } else if (ml.startsWith("#")) {
                                    ml = ml.substring(1);
                                }
                                sb.append(ml.replace("#}", "}")).append('\n');
                            }
                            jsonText = sb.toString();
                            i = j;
                        }
                        if (!jsonText.isEmpty()) {
                            if (hasTrailingJsonComma(jsonText)) {
                                addDiag(errors, "mixin_json", rel, startLine, "trailing comma in #mixin JSON block");
                            }
                            try {
                                JsonReader jr = new JsonReader(new StringReader(jsonText));
                                jr.setLenient(true);
                                JsonElement parsed = new JsonParser().parse(jr);
                                if (parsed != null && parsed.isJsonObject()) {
                                    JsonObject jo = parsed.getAsJsonObject();
                                    if (annKind.isEmpty() && jo.has("targets")) {
                                        pendingTargets.clear();
                                        JsonElement tEl = jo.get("targets");
                                        if (tEl.isJsonPrimitive()) {
                                            pendingTargets.add(tEl.getAsString());
                                        } else if (tEl.isJsonArray()) {
                                            JsonArray ta = tEl.getAsJsonArray();
                                            for (int ti = 0; ti < ta.size(); ti++) {
                                                pendingTargets.add(ta.get(ti).getAsString());
                                            }
                                        }
                                        for (int ti = 0; ti < pendingTargets.size(); ti++) {
                                            String tgt = pendingTargets.get(ti);
                                            byte[] tb = loadClassBytes(cl, tgt);
                                            if (tb != null) {
                                                targetBytes.put(tgt, tb);
                                            } else if (!classExistsRuntime(cl, tgt)) {
                                                String hint = suggestInnerDollar(cl, tgt);
                                                addDiag(errors, "mixin_target_missing", rel, startLine,
                                                    "Mixin target class not found: " + tgt + (hint != null ? " (did you mean " + hint + "?)" : ""));
                                            }
                                        }
                                    } else if (!annKind.isEmpty()) {
                                        pendingMemberKinds.add(annKind);
                                        pendingMemberAnns.add(jo);
                                        pendingMemberLines.add(Integer.valueOf(startLine));
                                    }
                                }
                            } catch (Throwable jsonErr) {
                                addDiag(errors, "mixin_json", rel, startLine, "Invalid #mixin JSON: " + jsonErr.getMessage());
                            }
                        }
                        i++;
                        continue;
                    }
                    if (ZENCLASS_RE.matcher(trimmed).find()) {
                        pendingMemberKinds.clear();
                        pendingMemberAnns.clear();
                        pendingMemberLines.clear();
                    } else if (FN_OR_FIELD_RE.matcher(trimmed).find() && !pendingMemberAnns.isEmpty()) {
                        for (int ai = 0; ai < pendingMemberAnns.size(); ai++) {
                            checkMixinAnnotationAgainstTargets(
                                rel,
                                pendingMemberLines.get(ai).intValue(),
                                pendingMemberKinds.get(ai),
                                pendingMemberAnns.get(ai),
                                pendingTargets,
                                targetBytes,
                                cl,
                                errors,
                                warnings);
                        }
                        pendingMemberKinds.clear();
                        pendingMemberAnns.clear();
                        pendingMemberLines.clear();
                    } else if (!trimmed.isEmpty() && !trimmed.startsWith("//") && !trimmed.startsWith("#")) {
                        pendingMemberKinds.clear();
                        pendingMemberAnns.clear();
                        pendingMemberLines.clear();
                    }
                    i++;
                }
            } catch (Throwable t) {
                addDiag(warnings, "mixin_scan", rel, 0, "failed scanning mixin file: " + t.getMessage());
            }
        }
        return mixinFiles;
    }

    private static byte[] loadClassBytes(ClassLoader cl, String dotOrSlash) {
        String dotName = dotOrSlash.replace('/', '.');
        String res = dotName.replace('.', '/') + ".class";
        try (InputStream is = cl.getResourceAsStream(res)) {
            if (is != null) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) > 0) {
                    bos.write(buf, 0, n);
                }
                return bos.toByteArray();
            }
        } catch (Throwable ignored) {
        }
        // Fallback for Forge/Cleanroom runtime LaunchClassLoader (vanilla MC & ASM-transformed classes).
        try {
            Class<?> launchCls = Class.forName("net.minecraft.launchwrapper.Launch");
            Object lcl = launchCls.getField("classLoader").get(null);
            if (lcl != null) {
                byte[] b = (byte[]) lcl.getClass().getMethod("getClassBytes", String.class).invoke(lcl, dotName);
                if (b != null) {
                    return b;
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static boolean classExistsRuntime(ClassLoader cl, String dotOrSlash) {
        if (loadClassBytes(cl, dotOrSlash) != null) {
            return true;
        }
        String dotName = dotOrSlash.replace('/', '.');
        try {
            Class.forName(dotName, false, cl);
            return true;
        } catch (Throwable ignored) {
        }
        try {
            Class<?> launchCls = Class.forName("net.minecraft.launchwrapper.Launch");
            ClassLoader lcl = (ClassLoader) launchCls.getField("classLoader").get(null);
            if (lcl != null) {
                Class.forName(dotName, false, lcl);
                return true;
            }
        } catch (Throwable ignored) {
        }
        return false;
    }

    private static String suggestInnerDollar(ClassLoader cl, String dotName) {
        int lastDot = dotName.lastIndexOf('.');
        if (lastDot <= 0) {
            return null;
        }
        String candidate = dotName.substring(0, lastDot) + "$" + dotName.substring(lastDot + 1);
        return classExistsRuntime(cl, candidate) ? candidate : null;
    }

    @SuppressWarnings("unchecked")
    private static void checkMixinAnnotationAgainstTargets(
            String rel, int line, String kind, JsonObject jo,
            List<String> targets, Map<String, byte[]> targetBytes,
            ClassLoader cl, JsonArray errors, JsonArray warnings) {
        if (targets.isEmpty()) {
            return;
        }
        List<String> methodSpecs = new ArrayList<String>();
        // @Definition(method = "Lowner;target(...)") describes an expression/method inside the target body, not on targets.
        if (!"Definition".equalsIgnoreCase(kind) && jo.has("method")) {
            JsonElement me = jo.get("method");
            if (me.isJsonPrimitive()) {
                methodSpecs.add(me.getAsString());
            } else if (me.isJsonArray()) {
                JsonArray ma = me.getAsJsonArray();
                for (int i = 0; i < ma.size(); i++) {
                    methodSpecs.add(ma.get(i).getAsString());
                }
            }
        }
        List<String> atTargets = new ArrayList<String>();
        if (jo.has("at")) {
            JsonElement atEl = jo.get("at");
            if (atEl.isJsonObject()) {
                JsonObject at = atEl.getAsJsonObject();
                if (at.has("target") && at.get("target").isJsonPrimitive()) {
                    atTargets.add(at.get("target").getAsString());
                }
            } else if (atEl.isJsonArray()) {
                JsonArray aa = atEl.getAsJsonArray();
                for (int i = 0; i < aa.size(); i++) {
                    if (aa.get(i).isJsonObject()) {
                        JsonObject at = aa.get(i).getAsJsonObject();
                        if (at.has("target") && at.get("target").isJsonPrimitive()) {
                            atTargets.add(at.get("target").getAsString());
                        }
                    }
                }
            }
        }
        if (methodSpecs.isEmpty() && atTargets.isEmpty()) {
            return;
        }

        try {
            Class<?> crCls = Class.forName("org.objectweb.asm.ClassReader");
            Class<?> cnCls = Class.forName("org.objectweb.asm.tree.ClassNode");
            Class<?> cvCls = Class.forName("org.objectweb.asm.ClassVisitor");
            Class<?> typeCls = Class.forName("org.objectweb.asm.Type");
            Method getMethodDesc = typeCls.getMethod("getMethodDescriptor", Method.class);
            Method getCtorDesc = typeCls.getMethod("getConstructorDescriptor", java.lang.reflect.Constructor.class);
            Field methodsField = cnCls.getField("methods");
            Field nameField = Class.forName("org.objectweb.asm.tree.MethodNode").getField("name");
            Field descField = Class.forName("org.objectweb.asm.tree.MethodNode").getField("desc");

            for (int ti = 0; ti < targets.size(); ti++) {
                String tgt = targets.get(ti);
                byte[] tb = targetBytes.get(tgt);
                List<Object> mNodes = null;
                if (tb != null) {
                    Object cn = cnCls.getConstructor().newInstance();
                    Object cr = crCls.getConstructor(byte[].class).newInstance((Object) tb);
                    crCls.getMethod("accept", cvCls, int.class).invoke(cr, cn, Integer.valueOf(0));
                    mNodes = (List<Object>) methodsField.get(cn);
                }
                Class<?> rtCls = findRuntimeClass(cl, tgt);
                if (mNodes == null && rtCls == null) {
                    continue;
                }

                for (int mi = 0; mi < methodSpecs.size(); mi++) {
                    String spec = methodSpecs.get(mi);
                    String cleanSpec = spec;
                    if (cleanSpec.startsWith("L") && cleanSpec.contains(";")) {
                        cleanSpec = cleanSpec.substring(cleanSpec.indexOf(';') + 1);
                    }
                    String wantName = cleanSpec;
                    String wantDesc = null;
                    int paren = cleanSpec.indexOf('(');
                    if (paren >= 0) {
                        wantName = cleanSpec.substring(0, paren);
                        wantDesc = cleanSpec.substring(paren);
                    }
                    boolean found = false;
                    if (mNodes != null) {
                        found = "*".equals(wantName) && !mNodes.isEmpty();
                        for (int ni = 0; !found && ni < mNodes.size(); ni++) {
                            Object mn = mNodes.get(ni);
                            String mnName = (String) nameField.get(mn);
                            String mnDesc = (String) descField.get(mn);
                            boolean nameMatch = wantName.equals(mnName)
                                || (wantName.endsWith("*") && mnName.startsWith(wantName.substring(0, wantName.length() - 1)));
                            if (nameMatch && (wantDesc == null || wantDesc.equals(mnDesc))) {
                                found = true;
                            }
                        }
                    }
                    if (!found && rtCls != null) {
                        if ("*".equals(wantName) && (rtCls.getDeclaredMethods().length > 0 || rtCls.getDeclaredConstructors().length > 0)) {
                            found = true;
                        } else if ("<init>".equals(wantName)) {
                            for (java.lang.reflect.Constructor<?> rc : rtCls.getDeclaredConstructors()) {
                                if (wantDesc == null || wantDesc.equals(getCtorDesc.invoke(null, rc))) {
                                    found = true;
                                    break;
                                }
                            }
                        } else {
                            for (Method rm : rtCls.getDeclaredMethods()) {
                                String rmName = rm.getName();
                                boolean nameMatch = wantName.equals(rmName)
                                    || (wantName.endsWith("*") && rmName.startsWith(wantName.substring(0, wantName.length() - 1)));
                                if (nameMatch) {
                                    if (wantDesc == null || wantDesc.equals(getMethodDesc.invoke(null, rm))) {
                                        found = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    if (!found) {
                        addDiag(errors, "mixin_method_missing", rel, line,
                            "@" + kind + " target method '" + spec + "' not found on " + tgt);
                    }
                }
            }

            for (int ai = 0; ai < atTargets.size(); ai++) {
                validateAtTargetDescriptor(rel, line, kind, atTargets.get(ai), cl, errors, warnings);
            }
        } catch (Throwable t) {
            addDiag(warnings, "mixin_check_exc", rel, line, "mixin target check failed: " + t.getMessage());
        }
    }

    @SuppressWarnings("unchecked")
    private static void validateAtTargetDescriptor(
            String rel, int line, String kind, String atTarget,
            ClassLoader cl, JsonArray errors, JsonArray warnings) {
        // Descriptor format: Lpkg/Class;method(Args)Ret or Lpkg/Class;field:Type
        if (!atTarget.startsWith("L") || !atTarget.contains(";")) {
            return;
        }
        int semi = atTarget.indexOf(';');
        String ownerInternal = atTarget.substring(1, semi);
        String member = atTarget.substring(semi + 1);
        byte[] ob = loadClassBytes(cl, ownerInternal);
        if (ob != null) {
            try {
                Class<?> crCls = Class.forName("org.objectweb.asm.ClassReader");
                Class<?> cnCls = Class.forName("org.objectweb.asm.tree.ClassNode");
                Class<?> cvCls = Class.forName("org.objectweb.asm.ClassVisitor");
                Object cn = cnCls.getConstructor().newInstance();
                Object cr = crCls.getConstructor(byte[].class).newInstance((Object) ob);
                crCls.getMethod("accept", cvCls, int.class).invoke(cr, cn, Integer.valueOf(0));

                int colon = member.indexOf(':');
                int paren = member.indexOf('(');
                if (paren >= 0) {
                    String mName = member.substring(0, paren);
                    String mDesc = member.substring(paren);
                    List<Object> mNodes = (List<Object>) cnCls.getField("methods").get(cn);
                    Field nf = Class.forName("org.objectweb.asm.tree.MethodNode").getField("name");
                    Field df = Class.forName("org.objectweb.asm.tree.MethodNode").getField("desc");
                    for (int i = 0; i < mNodes.size(); i++) {
                        Object mn = mNodes.get(i);
                        if (mName.equals(nf.get(mn)) && mDesc.equals(df.get(mn))) {
                            return;
                        }
                    }
                } else if (colon >= 0) {
                    String fName = member.substring(0, colon);
                    String fDesc = member.substring(colon + 1);
                    List<Object> fNodes = (List<Object>) cnCls.getField("fields").get(cn);
                    Field nf = Class.forName("org.objectweb.asm.tree.FieldNode").getField("name");
                    Field df = Class.forName("org.objectweb.asm.tree.FieldNode").getField("desc");
                    for (int i = 0; i < fNodes.size(); i++) {
                        Object fn = fNodes.get(i);
                        if (fName.equals(nf.get(fn)) && fDesc.equals(df.get(fn))) {
                            return;
                        }
                    }
                } else {
                    return;
                }
            } catch (Throwable t) {
                addDiag(warnings, "mixin_at_exc", rel, line, "@" + kind + " at.target check failed: " + t.getMessage());
            }
        }
        Class<?> rtCls = findRuntimeClass(cl, ownerInternal);
        if (rtCls == null) {
            if (ob == null) {
                addDiag(errors, "mixin_at_owner_missing", rel, line,
                    "@" + kind + " at.target owner class not found: " + ownerInternal.replace('/', '.'));
            }
            return;
        }
        try {
            Class<?> typeCls = Class.forName("org.objectweb.asm.Type");
            int colon = member.indexOf(':');
            int paren = member.indexOf('(');
            List<Class<?>> queue = new ArrayList<Class<?>>();
            Set<Class<?>> visited = new HashSet<Class<?>>();
            queue.add(rtCls);
            while (!queue.isEmpty()) {
                Class<?> cur = queue.remove(0);
                if (!visited.add(cur)) {
                    continue;
                }
                if (paren >= 0) {
                    String mName = member.substring(0, paren);
                    String mDesc = member.substring(paren);
                    if ("<init>".equals(mName) && cur == rtCls) {
                        Method getCtorDesc = typeCls.getMethod("getConstructorDescriptor", java.lang.reflect.Constructor.class);
                        for (java.lang.reflect.Constructor<?> rc : cur.getDeclaredConstructors()) {
                            if (mDesc.equals(getCtorDesc.invoke(null, rc))) {
                                return;
                            }
                        }
                    } else {
                        Method getMethodDesc = typeCls.getMethod("getMethodDescriptor", Method.class);
                        for (Method rm : cur.getDeclaredMethods()) {
                            if (mName.equals(rm.getName()) && mDesc.equals(getMethodDesc.invoke(null, rm))) {
                                return;
                            }
                        }
                    }
                } else if (colon >= 0) {
                    String fName = member.substring(0, colon);
                    String fDesc = member.substring(colon + 1);
                    Method getDesc = typeCls.getMethod("getDescriptor", Class.class);
                    for (Field rf : cur.getDeclaredFields()) {
                        if (fName.equals(rf.getName()) && fDesc.equals(getDesc.invoke(null, rf.getType()))) {
                            return;
                        }
                    }
                }
                if (cur.getSuperclass() != null) {
                    queue.add(cur.getSuperclass());
                }
                Class<?>[] ifaces = cur.getInterfaces();
                for (int ii = 0; ii < ifaces.length; ii++) {
                    queue.add(ifaces[ii]);
                }
            }
            if (paren >= 0) {
                addDiag(warnings, "mixin_at_method_not_direct", rel, line,
                    "@" + kind + " at.target method '" + member + "' not declared directly on " + ownerInternal.replace('/', '.') + " (may be inherited)");
            } else if (colon >= 0) {
                addDiag(warnings, "mixin_at_field_not_direct", rel, line,
                    "@" + kind + " at.target field '" + member + "' not declared directly on " + ownerInternal.replace('/', '.') + " (may be inherited)");
            }
        } catch (Throwable t) {
            addDiag(warnings, "mixin_at_exc", rel, line, "@" + kind + " at.target check failed: " + t.getMessage());
        }
    }
}
