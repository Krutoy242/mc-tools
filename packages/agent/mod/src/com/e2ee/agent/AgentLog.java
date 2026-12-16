package com.e2ee.agent;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.io.File;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.util.Map;

/**
 * Eternal self-trimming JSONL logger for automation-only events in logs/e2ee-agent.jsonl.
 * Tracks boot, screen transitions, tick stalls, auto-join, modal confirmations,
 * world resets, inventory changes, zscheck results, and socket commands.
 */
final class AgentLog {
    private static final long MAX_BYTES = 100L * 1024L * 1024L;
    private static final long TRIM_BYTES = 25L * 1024L * 1024L;
    private static final int CHECK_EVERY = 50;

    private static int writes = 0;
    private static boolean warned = false;

    private AgentLog() {
    }

    static File logFile() {
        return new File(new File(Mc.gameDirSafe(), "logs"), "e2ee-agent.jsonl");
    }

    static synchronized void log(String event, JsonObject fields) {
        if (!AgentMod.isAutomationActive()) {
            return;
        }
        try {
            File file = logFile();
            File parent = file.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            JsonObject entry = new JsonObject();
            entry.addProperty("ts", Instant.now().toString());
            entry.addProperty("bootId", AgentMod.BOOT_ID);
            entry.addProperty("event", event);
            if (fields != null) {
                for (Map.Entry<String, JsonElement> e : fields.entrySet()) {
                    entry.add(e.getKey(), e.getValue());
                }
            }
            byte[] line = (SocketServer.GSON.toJson(entry) + "\n").getBytes(StandardCharsets.UTF_8);
            Files.write(
                file.toPath(),
                line,
                StandardOpenOption.CREATE,
                StandardOpenOption.WRITE,
                StandardOpenOption.APPEND
            );
            if (writes % CHECK_EVERY == 0) {
                trimIfOversized(file);
            }
            writes++;
        } catch (Throwable t) {
            if (!warned && AgentMod.LOG != null) {
                warned = true;
                AgentMod.LOG.warn("E2EE-AGENT automation log failed: " + t);
            }
        }
    }

    static void logMsg(String event, String key, String value) {
        JsonObject o = new JsonObject();
        o.addProperty(key, value);
        log(event, o);
    }

    private static void trimIfOversized(File file) throws Exception {
        long len = file.length();
        if (len <= MAX_BYTES) {
            return;
        }
        File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
        try {
            try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                long pos = Math.min(TRIM_BYTES, len);
                raf.seek(pos);
                int b;
                while ((b = raf.read()) != -1) {
                    if (b == '\n') {
                        break;
                    }
                }
                long start = raf.getFilePointer();
                if (start >= len) {
                    Files.write(tmp.toPath(), new byte[0], StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
                } else {
                    byte[] buf = new byte[64 * 1024];
                    try (java.io.OutputStream out = Files.newOutputStream(
                        tmp.toPath(),
                        StandardOpenOption.CREATE,
                        StandardOpenOption.TRUNCATE_EXISTING
                    )) {
                        int n;
                        while ((n = raf.read(buf)) > 0) {
                            out.write(buf, 0, n);
                        }
                    }
                }
            }
            try {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Exception ignored) {
                try {
                    Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
                } catch (Exception moveDenied) {
                    // Windows fallback when another reader holds an open handle without FILE_SHARE_DELETE.
                    byte[] kept = Files.readAllBytes(tmp.toPath());
                    Files.write(file.toPath(), kept, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
                }
            }
        } finally {
            try {
                if (tmp.exists()) {
                    tmp.delete();
                }
            } catch (Throwable ignored) {
            }
        }
    }
}
