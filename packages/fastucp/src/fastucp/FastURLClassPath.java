package fastucp;

import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodType;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.jar.JarFile;
import java.util.zip.ZipEntry;
import jdk.internal.loader.Resource;
import jdk.internal.loader.URLClassPath;
import net.lenni0451.reflect.Fields;
import net.lenni0451.reflect.JavaBypass;
import net.lenni0451.reflect.Methods;
import net.lenni0451.reflect.stream.RStream;
import net.lenni0451.reflect.stream.field.FieldWrapper;
import net.minecraft.launchwrapper.Launch;

public final class FastURLClassPath extends URLClassPath {
    private static final int[] EMPTY_INTS = new int[0];
    // Keep warnOnce: prevents silent breakage and log spam.
    private static final AtomicBoolean WARNED = new AtomicBoolean();

    private static final Method GET_LOADER;
    private static final Class<?> JAR_LOADER_CLASS;
    private static final Field JAR_FIELD;
    private static final MethodHandle LOADER_GET_RESOURCE;

    static {
        try {
            Class<?> loader = Class.forName("jdk.internal.loader.URLClassPath$Loader");
            JAR_LOADER_CLASS = Class.forName("jdk.internal.loader.URLClassPath$JarLoader");
            GET_LOADER = URLClassPath.class.getDeclaredMethod("getLoader", int.class);
            JAR_FIELD = JAR_LOADER_CLASS.getDeclaredField("jar");
            // Keep invokeExact handle: Methods.invoke allocates on hot path.
            LOADER_GET_RESOURCE = JavaBypass.TRUSTED_LOOKUP
                .unreflect(loader.getDeclaredMethod("getResource", String.class))
                .asType(MethodType.methodType(Resource.class, Object.class, String.class));
        } catch (Throwable t) {
            throw new ExceptionInInitializerError(t);
        }
    }

    // Keep int[] Snap merge: thread-safe exact classpath order.
    private record Snap(Object[] loaders, int[] always) {}

    private final ConcurrentHashMap<String, int[]> index = new ConcurrentHashMap<>(8192);
    private final ArrayList<Object> indexed = new ArrayList<>();
    private int[] alwaysBuf = EMPTY_INTS;
    private int alwaysCount;

    private volatile Snap snap;
    private Thread indexing;

    static void install() {
        // Pre-load inner record before swapping any ucp field.
        new Snap(new Object[0], EMPTY_INTS);
        int hooked = hook(Launch.classLoader) ? 1 : 0;
        ClassLoader app = ClassLoader.getSystemClassLoader();
        if (app != null && app != Launch.classLoader) {
            try {
                if (hook(app)) hooked++;
            } catch (Throwable t) {
                FastUcpPlugin.LOG.warn("Could not hook AppClassLoader.ucp", t);
            }
        }
        FastUcpPlugin.LOG.info("Installed FastURLClassPath on {} classloader(s)", hooked);
    }

    private static boolean hook(ClassLoader cl) {
        FieldWrapper ucp = RStream.of(cl).withSuper().fields().opt("ucp").orElse(null);
        if (ucp == null) return false;
        URLClassPath old = ucp.get();
        if (old == null || old instanceof FastURLClassPath) return false;
        ucp.set(new FastURLClassPath(old));
        return true;
    }

    private FastURLClassPath(URLClassPath oldUcp) {
        super(new URL[0]);
        synchronized (oldUcp) {
            for (Field f : Fields.getDeclaredFields(URLClassPath.class)) {
                if (!Modifier.isStatic(f.getModifiers())) {
                    Fields.copy(oldUcp, this, f);
                }
            }
        }
    }

    @Override public synchronized void addURL(URL url) { super.addURL(url); this.snap = null; }
    @Override public URL findResource(String name) { Resource r = getResource(name); return r != null ? r.getURL() : null; }
    @Override public Enumeration<URL> findResources(String name) { return enumerate(name, true); }
    @Override public Enumeration<Resource> getResources(String name) { return enumerate(name, false); }

    @Override
    public Resource getResource(String name) {
        if (mustFallback(name)) return super.getResource(name);
        Snap s = this.snap;
        if (s == null && (s = syncAndIndex()) == null) return super.getResource(name);
        int[] cands = index.getOrDefault(indexKey(name), EMPTY_INTS);
        int[] always = s.always();
        Object[] loaders = s.loaders();
        for (int ci = 0, ai = 0; ci < cands.length || ai < always.length; ) {
            int c = ci < cands.length ? cands[ci] : Integer.MAX_VALUE;
            int a = ai < always.length ? always[ai] : Integer.MAX_VALUE;
            int idx = Math.min(c, a);
            if (c == idx) ci++;
            if (a == idx) ai++;
            if (idx >= loaders.length) break;
            try {
                Resource r = (Resource) LOADER_GET_RESOURCE.invokeExact(loaders[idx], name);
                if (r != null) return r;
            } catch (Error e) {
                throw e;
            } catch (Throwable t) {
                warnOnce("FastURLClassPath lookup failed; falling back to stock URLClassPath", t);
                return super.getResource(name);
            }
        }
        return null;
    }

    // Lazy enumeration required: eager scan regressed findResources CPU.
    @SuppressWarnings("unchecked")
    private <T> Enumeration<T> enumerate(String name, boolean asUrl) {
        if (mustFallback(name)) {
            return (Enumeration<T>) (asUrl ? super.findResources(name) : super.getResources(name));
        }
        Snap s = this.snap;
        if (s == null && (s = syncAndIndex()) == null) {
            return (Enumeration<T>) (asUrl ? super.findResources(name) : super.getResources(name));
        }
        int[] cands = index.getOrDefault(indexKey(name), EMPTY_INTS);
        int[] always = s.always();
        if (cands.length == 0 && always.length == 0) return Collections.emptyEnumeration();
        Object[] loaders = s.loaders();
        return new Enumeration<T>() {
            private int ci, ai;
            private T next;

            private boolean advance() {
                if (next != null) return true;
                while (ci < cands.length || ai < always.length) {
                    int c = ci < cands.length ? cands[ci] : Integer.MAX_VALUE;
                    int a = ai < always.length ? always[ai] : Integer.MAX_VALUE;
                    int idx = Math.min(c, a);
                    if (c == idx) ci++;
                    if (a == idx) ai++;
                    if (idx >= loaders.length) break;
                    try {
                        Resource r = (Resource) LOADER_GET_RESOURCE.invokeExact(loaders[idx], name);
                        if (r != null) { next = (T) (asUrl ? r.getURL() : r); return true; }
                    } catch (Error e) {
                        throw e;
                    } catch (Throwable t) {
                        warnOnce("FastURLClassPath enumeration lookup failed; skipping loader", t);
                    }
                }
                return false;
            }

            @Override public boolean hasMoreElements() { return advance(); }
            @Override public T nextElement() {
                if (!advance()) throw new NoSuchElementException();
                T res = next;
                next = null;
                return res;
            }
        };
    }

    private synchronized Snap syncAndIndex() {
        if (this.snap != null) return this.snap;
        if (indexing == Thread.currentThread()) return null;
        indexing = Thread.currentThread();
        try {
            while (true) {
                int i = indexed.size();
                Object loader;
                try {
                    loader = Methods.invoke(this, GET_LOADER, i);
                } catch (Error e) {
                    throw e;
                } catch (Throwable t) {
                    warnOnce("FastURLClassPath getLoader failed; falling back to stock URLClassPath", t);
                    return null;
                }
                if (loader == null) break;
                indexLoader(i, loader);
                indexed.add(loader);
            }
            Snap s = new Snap(
                indexed.toArray(),
                alwaysCount == 0 ? EMPTY_INTS : Arrays.copyOf(alwaysBuf, alwaysCount));
            this.snap = s;
            return s;
        } finally {
            indexing = null;
        }
    }

    private void indexLoader(int idx, Object loader) {
        if (!JAR_LOADER_CLASS.isInstance(loader)) { addAlways(idx); return; }
        try {
            JarFile jar = Fields.getObject(loader, JAR_FIELD);
            if (jar == null) { addAlways(idx); return; }
            boolean mr = jar.isMultiRelease();
            Set<String> seenDirs = new HashSet<>(64);
            Enumeration<? extends ZipEntry> en = jar.entries();
            while (en.hasMoreElements()) {
                String name = en.nextElement().getName();
                if (name == null || name.isEmpty()) continue;
                boolean isDir = name.charAt(name.length() - 1) == '/';
                if (isDir) {
                    if (name.length() == 1) continue;
                    indexEntry(idx, name, seenDirs);
                    name = name.substring(0, name.length() - 1);
                }
                indexEntry(idx, name, seenDirs);
                if (mr && name.startsWith("META-INF/versions/")) {
                    int slash = name.indexOf('/', 18);
                    if (slash > 18 && slash + 1 < name.length()) {
                        String sub = name.substring(slash + 1);
                        if (isDir) indexEntry(idx, sub + "/", seenDirs);
                        indexEntry(idx, sub, seenDirs);
                    }
                }
            }
        } catch (Error e) {
            throw e;
        } catch (Throwable t) {
            warnOnce("Failed to index loader " + idx + "; marking alwaysCheck", t);
            addAlways(idx);
        }
    }

    private void indexEntry(int idx, String name, Set<String> seenDirs) {
        String key = indexKey(name);
        if (key.charAt(key.length() - 1) != '/' || seenDirs.add(key)) {
            int[] prev = index.get(key);
            if (prev == null) {
                index.put(key, new int[]{idx});
            } else if (prev[prev.length - 1] != idx) {
                int[] next = Arrays.copyOf(prev, prev.length + 1);
                next[prev.length] = idx;
                index.put(key, next);
            }
        }
    }

    private static String indexKey(String name) {
        int slash = name.lastIndexOf('/');
        boolean exact = slash < 0 || (slash == 8 && name.startsWith("META-INF/"))
            || (slash == 17 && name.startsWith("META-INF/services/"));
        return exact ? name : name.substring(0, slash + 1);
    }

    private void addAlways(int idx) {
        if (alwaysCount == alwaysBuf.length) {
            alwaysBuf = Arrays.copyOf(alwaysBuf, Math.max(4, alwaysBuf.length * 2));
        }
        alwaysBuf[alwaysCount++] = idx;
    }

    private static boolean mustFallback(String name) {
        return name == null || name.isEmpty() || name.startsWith("/")
            || name.startsWith(".") || name.contains("//") || name.contains("/.");
    }

    private static void warnOnce(String msg, Throwable t) {
        if (WARNED.compareAndSet(false, true)) {
            FastUcpPlugin.LOG.warn(msg, t);
        }
    }
}
