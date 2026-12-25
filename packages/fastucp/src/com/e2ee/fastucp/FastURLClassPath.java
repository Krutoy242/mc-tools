package com.e2ee.fastucp;

import java.io.IOException;
import java.lang.invoke.MethodHandle;
import java.net.URL;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.jar.JarFile;
import java.util.zip.ZipEntry;
import jdk.internal.loader.Resource;
import jdk.internal.loader.URLClassPath;

public final class FastURLClassPath extends URLClassPath {
    private static final int[] EMPTY_INTS = new int[0];
    private static final Object[] EMPTY_LOADERS = new Object[0];
    private static final int RUNTIME_JAVA_FEATURE = Runtime.version().feature();

    record IndexSnapshot(Object[] loaders, int[] alwaysCheck, boolean exhausted) {}

    // --- State ---

    private final String label;
    private final FastUcpInstaller.Handles h;
    private final ArrayDeque<URL> unopenedRef;
    private final ArrayList<Object> loadersRef;

    // Arrays stored in CHM values are immutable once published; writes occur only under synchronized(this).
    private final ConcurrentHashMap<String, int[]> dirToLoaders = new ConcurrentHashMap<>(16384, 0.75f, 4);
    private final ConcurrentHashMap<String, int[]> exactToLoaders = new ConcurrentHashMap<>(4096, 0.75f, 4);

    private int indexedCount;
    private int[] alwaysCheckList = EMPTY_INTS;
    private int alwaysCheckCount;

    private volatile IndexSnapshot snap;
    private volatile boolean dirty = true;
    private volatile boolean hasBackslashEntries;

    private final ThreadLocal<Boolean> inIndexing = ThreadLocal.withInitial(() -> Boolean.FALSE);

    private final AtomicLong lookups = new AtomicLong();
    private final AtomicLong hits = new AtomicLong();
    private final AtomicLong zeroJarMisses = new AtomicLong();
    private final AtomicLong zeroMisses = new AtomicLong();
    private final AtomicLong backslashFast = new AtomicLong();
    private final AtomicLong fallbacks = new AtomicLong();
    private final AtomicLong probes = new AtomicLong();
    private final AtomicLong probesSaved = new AtomicLong();
    private final AtomicLong indexNanos = new AtomicLong();

    @SuppressWarnings("unchecked")
    FastURLClassPath(String label, URLClassPath oldUcp, FastUcpInstaller.Handles h) throws Throwable {
        super(new URL[0]);
        this.label = label;
        this.h = h;
        synchronized (oldUcp) {
            FastUcpInstaller.copyFields(oldUcp, this);
            this.unopenedRef = (ArrayDeque<URL>) FastUcpInstaller.field(URLClassPath.class, "unopenedUrls").get(this);
            this.loadersRef = (ArrayList<Object>) FastUcpInstaller.field(URLClassPath.class, "loaders").get(this);
        }
        this.snap = new IndexSnapshot(EMPTY_LOADERS, EMPTY_INTS, false);
        indexAlreadyOpen();
    }

    // --- Indexing ---

    private void indexAlreadyOpen() {
        synchronized (this) {
            long t0 = System.nanoTime();
            Boolean prev = inIndexing.get();
            inIndexing.set(Boolean.TRUE);
            try {
                int open = loadersRef.size();
                for (int i = indexedCount; i < open; i++) {
                    Object loader = loadersRef.get(i);
                    if (loader != null) {
                        indexLoader(i, loader);
                    }
                    indexedCount = i + 1;
                }
                boolean empty;
                synchronized (unopenedRef) {
                    empty = unopenedRef.isEmpty();
                }
                publishSnapshot(empty);
            } finally {
                inIndexing.set(prev);
                indexNanos.addAndGet(System.nanoTime() - t0);
            }
        }
    }

    private IndexSnapshot ensureIndexed() {
        IndexSnapshot s = this.snap;
        return (!this.dirty && s.exhausted()) ? s : syncAndIndex();
    }

    private synchronized IndexSnapshot syncAndIndex() {
        Boolean prev = inIndexing.get();
        if (Boolean.TRUE.equals(prev)) {
            return this.snap;
        }
        long t0 = System.nanoTime();
        inIndexing.set(Boolean.TRUE);
        try {
            // Clear dirty before draining unopenedUrls so a concurrent addURL re-marks it.
            this.dirty = false;

            int existing = loadersRef.size();
            while (indexedCount < existing) {
                Object loader = loadersRef.get(indexedCount);
                if (loader != null) {
                    indexLoader(indexedCount, loader);
                }
                indexedCount++;
            }

            // Manifest Class-Path URLs pushed by getLoader(i) land at indices > i, keeping [0..i] stable.
            while (true) {
                Object loader;
                try {
                    loader = h.getLoader().invoke(this, indexedCount);
                } catch (Throwable t) {
                    this.dirty = true;
                    publishSnapshot(false);
                    return this.snap;
                }
                if (loader == null) {
                    break;
                }
                indexLoader(indexedCount, loader);
                indexedCount++;
            }

            boolean exhausted;
            synchronized (unopenedRef) {
                exhausted = unopenedRef.isEmpty() && !this.dirty;
            }
            publishSnapshot(exhausted);
            return this.snap;
        } finally {
            inIndexing.set(prev);
            indexNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private void publishSnapshot(boolean exhausted) {
        Object[] loaders = indexedCount == 0 ? EMPTY_LOADERS : new Object[indexedCount];
        for (int i = 0; i < indexedCount; i++) {
            loaders[i] = loadersRef.get(i);
        }
        int[] always = alwaysCheckCount == 0 ? EMPTY_INTS : Arrays.copyOf(alwaysCheckList, alwaysCheckCount);
        this.snap = new IndexSnapshot(loaders, always, exhausted);
    }

    private void addAlwaysCheck(int idx) {
        if (alwaysCheckCount == alwaysCheckList.length) {
            alwaysCheckList = Arrays.copyOf(alwaysCheckList, Math.max(4, alwaysCheckList.length * 2));
        }
        alwaysCheckList[alwaysCheckCount++] = idx;
    }

    private void indexLoader(int idx, Object loader) {
        if (!h.jarLoaderClass().isInstance(loader)) {
            addAlwaysCheck(idx);
            return;
        }
        JarFile jar;
        try {
            jar = (JarFile) h.jarLoaderGetJar().invoke(loader);
        } catch (Throwable t) {
            addAlwaysCheck(idx);
            return;
        }
        if (jar == null) {
            addAlwaysCheck(idx);
            return;
        }
        boolean multiRelease;
        try {
            multiRelease = jar.isMultiRelease();
        } catch (Throwable t) {
            multiRelease = false;
        }
        try {
            Set<String> seenDirs = new HashSet<>(64);
            Enumeration<? extends ZipEntry> en = jar.entries();
            while (en.hasMoreElements()) {
                String name = en.nextElement().getName();
                if (name == null || name.isEmpty() || name.charAt(name.length() - 1) == '/') {
                    continue;
                }
                if (name.indexOf('\\') >= 0) {
                    hasBackslashEntries = true;
                }
                indexEntry(idx, name, seenDirs);
                if (multiRelease && name.startsWith("META-INF/versions/")) {
                    int slash = name.indexOf('/', 18);
                    int ver = slash > 18 ? parsePositiveInt(name, 18, slash) : -1;
                    if (ver > 0 && ver <= RUNTIME_JAVA_FEATURE && slash + 1 < name.length()) {
                        String logical = name.substring(slash + 1);
                        if (logical.charAt(logical.length() - 1) != '/') {
                            indexEntry(idx, logical, seenDirs);
                        }
                    }
                }
            }
        } catch (Throwable t) {
            addAlwaysCheck(idx);
        }
    }

    private void indexEntry(int idx, String name, Set<String> seenDirs) {
        int slash = name.lastIndexOf('/');
        String dir = slash < 0 ? "" : name.substring(0, slash + 1);
        if (isWideDir(dir)) {
            appendIndex(exactToLoaders, name, idx);
        } else if (seenDirs.add(dir)) {
            appendIndex(dirToLoaders, dir, idx);
        }
    }

    private static void appendIndex(ConcurrentHashMap<String, int[]> map, String key, int idx) {
        int[] prev = map.get(key);
        if (prev == null) {
            map.put(key, new int[]{idx});
        } else if (prev[prev.length - 1] != idx) {
            int[] next = Arrays.copyOf(prev, prev.length + 1);
            next[prev.length] = idx;
            map.put(key, next);
        }
    }

    private static boolean isWideDir(String dir) {
        return dir.isEmpty() || dir.equals("META-INF/") || dir.equals("META-INF/services/");
    }

    private static int parsePositiveInt(String s, int from, int to) {
        int val = 0;
        for (int i = from; i < to; i++) {
            char c = s.charAt(i);
            if (c < '0' || c > '9' || (val = val * 10 + (c - '0')) > 10000) {
                return -1;
            }
        }
        return val;
    }

    // --- Lookup ---

    @Override
    public synchronized void addURL(URL url) {
        super.addURL(url);
        this.dirty = true;
    }

    @Override
    public void addFile(String s) {
        super.addFile(s);
        this.dirty = true;
    }

    @Override
    public synchronized List<IOException> closeLoaders() {
        List<IOException> errs = super.closeLoaders();
        this.dirty = false;
        this.snap = new IndexSnapshot(EMPTY_LOADERS, EMPTY_INTS, true);
        return errs;
    }

    @Override
    public URL findResource(String name) {
        return (URL) lookupSingle(name, true);
    }

    @Override
    public Resource getResource(String name) {
        return (Resource) lookupSingle(name, false);
    }

    @Override
    public Enumeration<URL> findResources(String name) {
        return lookupAll(name, true);
    }

    @Override
    public Enumeration<Resource> getResources(String name) {
        return lookupAll(name, false);
    }

    private Object lookupSingle(String name, boolean asUrl) {
        if (mustFallback(name)) {
            fallbacks.incrementAndGet();
            return asUrl ? super.findResource(name) : super.getResource(name);
        }
        IndexSnapshot s = ensureIndexed();
        if (!s.exhausted()) {
            fallbacks.incrementAndGet();
            return asUrl ? super.findResource(name) : super.getResource(name);
        }
        lookups.incrementAndGet();
        Object[] loaders = s.loaders();
        int len = loaders.length;
        int[] cands = lookupCandidates(name);
        int[] always = s.alwaysCheck();
        if (cands.length == 0) {
            zeroJarMisses.incrementAndGet();
            if (always.length == 0) {
                zeroMisses.incrementAndGet();
                probesSaved.addAndGet(len);
                return null;
            }
        }

        MethodHandle invoke = asUrl ? h.loaderFindResource() : h.loaderGetResource();
        int ci = 0, ai = 0, cl = cands.length, al = always.length, probed = 0;
        while (ci < cl || ai < al) {
            int idx;
            if (ai >= al) {
                idx = cands[ci++];
            } else if (ci >= cl) {
                idx = always[ai++];
            } else if (cands[ci] < always[ai]) {
                idx = cands[ci++];
            } else if (always[ai] < cands[ci]) {
                idx = always[ai++];
            } else {
                idx = cands[ci++];
                ai++;
            }
            if (idx >= len) {
                break;
            }
            Object loader = loaders[idx];
            if (loader == null) {
                continue;
            }
            probed++;
            try {
                Object result = invoke.invoke(loader, name);
                if (result != null) {
                    hits.incrementAndGet();
                    probes.addAndGet(probed);
                    probesSaved.addAndGet(Math.max(0, (idx + 1) - probed));
                    return result;
                }
            } catch (Throwable t) {
                fallbacks.incrementAndGet();
                return asUrl ? super.findResource(name) : super.getResource(name);
            }
        }
        probes.addAndGet(probed);
        probesSaved.addAndGet(Math.max(0, len - probed));
        return null;
    }

    @SuppressWarnings("unchecked")
    private <T> Enumeration<T> lookupAll(String name, boolean asUrl) {
        if (mustFallback(name)) {
            fallbacks.incrementAndGet();
            return (Enumeration<T>) (asUrl ? super.findResources(name) : super.getResources(name));
        }
        IndexSnapshot s = ensureIndexed();
        if (!s.exhausted()) {
            fallbacks.incrementAndGet();
            return (Enumeration<T>) (asUrl ? super.findResources(name) : super.getResources(name));
        }
        lookups.incrementAndGet();
        int[] cands = lookupCandidates(name);
        int[] always = s.alwaysCheck();
        if (cands.length == 0) {
            zeroJarMisses.incrementAndGet();
            if (always.length == 0) {
                zeroMisses.incrementAndGet();
                probesSaved.addAndGet(s.loaders().length);
                return Collections.emptyEnumeration();
            }
        }
        MethodHandle invoke = asUrl ? h.loaderFindResource() : h.loaderGetResource();
        return new IndexedEnumeration<>(this, name, s.loaders(), mergeSorted(cands, always), invoke);
    }

    private boolean mustFallback(String name) {
        if (Boolean.TRUE.equals(inIndexing.get()) || name == null || name.isEmpty()) {
            return true;
        }
        int len = name.length();
        if (name.charAt(0) == '/' || name.charAt(len - 1) == '/') {
            return true;
        }
        for (int i = 0; i < len; i++) {
            char c = name.charAt(i);
            if (c == '\\' && hasBackslashEntries) {
                return true;
            }
            if (c == '/' && i + 1 < len && name.charAt(i + 1) == '/') {
                return true;
            }
            if (c == '.' && (i == 0 || name.charAt(i - 1) == '/')) {
                if (i + 1 == len || name.charAt(i + 1) == '/'
                    || (name.charAt(i + 1) == '.' && (i + 2 == len || name.charAt(i + 2) == '/'))) {
                    return true;
                }
            }
        }
        return false;
    }

    private int[] lookupCandidates(String name) {
        // JAR entries use '/'; when no JAR contains '\\', only alwaysCheck loaders (e.g. Windows FileLoader) matter.
        if (name.indexOf('\\') >= 0) {
            backslashFast.incrementAndGet();
            return EMPTY_INTS;
        }
        int slash = name.lastIndexOf('/');
        String dir = slash < 0 ? "" : name.substring(0, slash + 1);
        int[] found = isWideDir(dir) ? exactToLoaders.get(name) : dirToLoaders.get(dir);
        return found == null ? EMPTY_INTS : found;
    }

    private static int[] mergeSorted(int[] a, int[] b) {
        if (b.length == 0) {
            return a;
        }
        if (a.length == 0) {
            return b;
        }
        int[] out = new int[a.length + b.length];
        int i = 0, j = 0, k = 0;
        while (i < a.length && j < b.length) {
            if (a[i] < b[j]) {
                out[k++] = a[i++];
            } else if (b[j] < a[i]) {
                out[k++] = b[j++];
            } else {
                out[k++] = a[i++];
                j++;
            }
        }
        while (i < a.length) {
            out[k++] = a[i++];
        }
        while (j < b.length) {
            out[k++] = b[j++];
        }
        return k == out.length ? out : Arrays.copyOf(out, k);
    }

    static final class IndexedEnumeration<T> implements Enumeration<T> {
        private final FastURLClassPath owner;
        private final String name;
        private final Object[] loaders;
        private final int[] indices;
        private final MethodHandle invoke;
        private int pos;
        private T next;

        IndexedEnumeration(
            FastURLClassPath owner, String name, Object[] loaders, int[] indices, MethodHandle invoke
        ) {
            this.owner = owner;
            this.name = name;
            this.loaders = loaders;
            this.indices = indices;
            this.invoke = invoke;
        }

        @SuppressWarnings("unchecked")
        private boolean advance() {
            if (next != null) {
                return true;
            }
            while (pos < indices.length) {
                int idx = indices[pos++];
                if (idx >= loaders.length) {
                    break;
                }
                Object loader = loaders[idx];
                if (loader == null) {
                    continue;
                }
                owner.probes.incrementAndGet();
                try {
                    Object res = invoke.invoke(loader, name);
                    if (res != null) {
                        owner.hits.incrementAndGet();
                        next = (T) res;
                        return true;
                    }
                } catch (Throwable ignored) {
                }
            }
            return false;
        }

        @Override
        public boolean hasMoreElements() {
            return advance();
        }

        @Override
        public T nextElement() {
            if (!advance()) {
                throw new NoSuchElementException();
            }
            T value = next;
            next = null;
            return value;
        }
    }

    // --- Stats ---

    String formatStats() {
        IndexSnapshot s = this.snap;
        return String.format(
            Locale.ROOT,
            "[%s] indexed=%d alwaysCheck=%d dirs=%d exact=%d indexMs=%.1f | lookups=%d hits=%d zeroJarMiss=%d zeroMiss=%d backslashFast=%d fallbacks=%d probes=%d probesSaved=%d",
            label,
            s.loaders().length,
            s.alwaysCheck().length,
            dirToLoaders.size(),
            exactToLoaders.size(),
            indexNanos.get() / 1e6,
            lookups.get(),
            hits.get(),
            zeroJarMisses.get(),
            zeroMisses.get(),
            backslashFast.get(),
            fallbacks.get(),
            probes.get(),
            probesSaved.get()
        );
    }
}
