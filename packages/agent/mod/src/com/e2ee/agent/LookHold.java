package com.e2ee.agent;

import com.google.gson.JsonObject;
import net.minecraftforge.fml.common.ObfuscationReflectionHelper;
import net.minecraftforge.fml.common.eventhandler.SubscribeEvent;
import net.minecraftforge.fml.common.gameevent.TickEvent;

/**
 * Closed-loop head turn and persistent per-tick block gaze lock via raw LWJGL Mouse deltas.
 * One-shot mode (`armDegrees`) converges to target yaw/pitch and disarms.
 * Block-lock mode (`lockBlock`) recomputes yaw/pitch from the live eye position every
 * client tick and injects mouse deltas + refreshes EntityRenderer.getMouseOver(1.0f).
 */
final class LookHold {
    private static volatile boolean armed = false;
    private static volatile boolean blockLocked = false;
    private static double targetYaw;
    private static double targetPitch;
    private static double lockX;
    private static double lockY;
    private static double lockZ;
    private static float mult = 0.15f;
    private static int ticks = 0;

    static float sensitivityMult() throws Exception {
        Object mc = Mc.minecraft();
        Object gs = ObfuscationReflectionHelper.getPrivateValue(
            (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71474_y");
        float s = ((Number) ObfuscationReflectionHelper.getPrivateValue(
            (Class) Class.forName("net.minecraft.client.settings.GameSettings"),
            gs, "field_74341_c")).floatValue();
        float f = s * 0.6f + 0.2f;
        return f * f * f * 8.0f * 0.15f;
    }

    static float[] head() throws Exception {
        Object p = Mc.player();
        float yaw = ((Number) ObfuscationReflectionHelper.getPrivateValue(
            (Class) Mc.entityClass(), p, "field_70177_z")).floatValue();
        float pitch = ((Number) ObfuscationReflectionHelper.getPrivateValue(
            (Class) Mc.entityClass(), p, "field_70125_A")).floatValue();
        return new float[] {yaw, pitch};
    }

    static double wrap(double d) {
        while (d > 180.0) {
            d -= 360.0;
        }
        while (d < -180.0) {
            d += 360.0;
        }
        return d;
    }

    static float[] anglesTo(double tx, double ty, double tz) throws Exception {
        Object p = Mc.player();
        double px = Mc.d(p, "field_70165_t");
        double py = Mc.d(p, "field_70163_u");
        double pz = Mc.d(p, "field_70161_v");
        double eyeY = py + ((Number) p.getClass().getMethod("func_70047_e").invoke(p)).doubleValue();
        double dx = tx - px;
        double dy = ty - eyeY;
        double dz = tz - pz;
        float wantYaw = (float) (Math.atan2(-dx, dz) * 180.0 / Math.PI);
        float wantPitch = (float) (-(Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * 180.0 / Math.PI));
        wantPitch = Math.max(-90.0f, Math.min(90.0f, wantPitch));
        return new float[] {wantYaw, wantPitch};
    }

    // Headless bypass: vanilla may ignore the mouse turn while the window
    // is unfocused (inGameHasFocus=false). Force the flag with a field
    // write — NOT setIngameFocus, so the OS mouse and grab state stay put.
    static void ensureFocus() {
        try {
            Object mc = Mc.minecraft();
            Boolean f = (Boolean) ObfuscationReflectionHelper.getPrivateValue(
                (Class) Class.forName("net.minecraft.client.Minecraft"), mc, "field_71415_G");
            if (!Boolean.TRUE.equals(f)) {
                ObfuscationReflectionHelper.setPrivateValue(
                    (Class) Class.forName("net.minecraft.client.Minecraft"),
                    mc, Boolean.TRUE, "field_71415_G");
            }
        } catch (Exception e) {
            AgentMod.LOG.warn("E2EE-AGENT focus failed: " + e);
        }
    }

    static synchronized void armDegrees(double dYaw, double dPitch) throws Exception {
        blockLocked = false;
        float[] h = head();
        mult = sensitivityMult();
        targetYaw = h[0] + dYaw;
        targetPitch = Math.max(-90.0, Math.min(90.0, h[1] + dPitch));
        ticks = 0;
        armed = true;
        ensureFocus();
    }

    static synchronized void armTargetAngles(double yaw, double pitch) throws Exception {
        blockLocked = false;
        float[] h = head();
        mult = sensitivityMult();
        double dYaw = wrap(yaw - h[0]);
        targetYaw = h[0] + dYaw;
        targetPitch = Math.max(-90.0, Math.min(90.0, pitch));
        ticks = 0;
        armed = true;
        steerStep(false);
    }

    static synchronized void lockPoint(double tx, double ty, double tz) throws Exception {
        lockX = tx;
        lockY = ty;
        lockZ = tz;
        mult = sensitivityMult();
        blockLocked = true;
        armed = false;
        ensureFocus();
        steerStep(true);
    }

    static synchronized void unlock() {
        blockLocked = false;
        armed = false;
    }

    static boolean armed() {
        return armed || blockLocked;
    }

    static boolean isBlockLocked() {
        return blockLocked;
    }

    static JsonObject statusJson() {
        JsonObject o = SocketServer.ok();
        o.addProperty("locked", blockLocked);
        o.addProperty("armed", armed);
        if (blockLocked) {
            o.addProperty("x", lockX);
            o.addProperty("y", lockY);
            o.addProperty("z", lockZ);
        }
        return o;
    }

    private static void steerStep(boolean isLockMode) throws Exception {
        ensureFocus();
        float[] h = head();
        double wantYaw;
        double wantPitch;
        if (isLockMode) {
            float[] ang = anglesTo(lockX, lockY, lockZ);
            wantYaw = ang[0];
            wantPitch = ang[1];
        } else {
            wantYaw = targetYaw;
            wantPitch = targetPitch;
        }
        double remYaw = wrap(wantYaw - h[0]);
        double remPitch = wantPitch - h[1];
        if (!isLockMode) {
            if (Math.abs(remYaw) < 0.3 && Math.abs(remPitch) < 0.3) {
                armed = false;
                return;
            }
            if (++ticks > 25) {
                armed = false;
                return;
            }
        } else if (Math.abs(remYaw) < 0.05 && Math.abs(remPitch) < 0.05) {
            return;
        }
        mult = sensitivityMult();
        try {
            Class<?> disp = Actions.inputClass("org.lwjgl.opengl.Display", "org.lwjglx.opengl.Display");
            Class<?> mouse = Actions.inputClass("org.lwjgl.input.Mouse", "org.lwjglx.input.Mouse");
            boolean active = ((Boolean) disp.getMethod("isActive").invoke(null)).booleanValue();
            boolean grabbed = ((Boolean) mouse.getMethod("isGrabbed").invoke(null)).booleanValue();
            if (active && grabbed) {
                Actions.lookDeltaInject(mouse,
                    (float) (remYaw / mult), (float) (-remPitch / mult));
                return;
            }
        } catch (Throwable ignored) {
        }
        // Background/unfocused fallback: Entity.turn consumes degree/0.15 directly.
        Object p = Mc.player();
        p.getClass().getMethod("func_70082_c", float.class, float.class)
            .invoke(p, Float.valueOf((float) (remYaw / 0.15)), Float.valueOf((float) (-remPitch / 0.15)));
        RawHold.refreshMouseOver();
    }

    @SubscribeEvent
    public void onClientTick(TickEvent.ClientTickEvent e) {
        if (e.phase != TickEvent.Phase.START) {
            return;
        }
        if (!blockLocked && !armed) {
            return;
        }
        if (!Mc.isInWorldSafe() || Mc.isGamePausedSafe() || !"none".equals(Mc.screenNameSafe())) {
            return;
        }
        try {
            if (blockLocked) {
                steerStep(true);
            } else if (armed) {
                steerStep(false);
            }
        } catch (Exception ex) {
            AgentMod.LOG.warn("E2EE-AGENT lookhold failed: " + ex);
            armed = false;
            blockLocked = false;
        }
    }
}
