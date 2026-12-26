package com.e2ee.agent;

import java.lang.reflect.Method;
import net.minecraftforge.client.event.EntityViewRenderEvent;
import net.minecraftforge.client.event.RenderGameOverlayEvent;
import net.minecraftforge.client.event.RenderHandEvent;
import net.minecraftforge.fml.common.eventhandler.EventPriority;
import net.minecraftforge.fml.common.eventhandler.SubscribeEvent;
import net.minecraftforge.fml.common.gameevent.TickEvent;

/**
 * Client render hooks for the 3D workbench studio:
 * suppresses vanilla/mod overlays and hand, overrides FOV for telephoto
 * orthographic-like shots, disables GL fog, and counts rendered frames.
 */
final class StudioHooks {
    static volatile boolean active = false;
    static volatile boolean hideOverlays = false;
    static volatile boolean disableFog = false;
    static volatile float overrideFov = -1.0f;
    static volatile long renderFrames = 0L;

    private static boolean fogResolved = false;
    private static boolean fogWarned = false;
    private static Method mSetFog;
    private static Object fogModeExp;
    private static Method mDisableFog;
    private static Method mSetFogStart;
    private static Method mSetFogEnd;
    private static Method mSetFogDensity;

    static void reset() {
        active = false;
        hideOverlays = false;
        disableFog = false;
        overrideFov = -1.0f;
    }

    private static void resolveFogMethods() {
        if (fogResolved) {
            return;
        }
        fogResolved = true;
        try {
            Class<?> gsm = Class.forName("net.minecraft.client.renderer.GlStateManager");
            try {
                Class<?> fogModeCls = Class.forName("net.minecraft.client.renderer.GlStateManager$FogMode");
                fogModeExp = Enum.valueOf((Class<Enum>) fogModeCls.asSubclass(Enum.class), "EXP");
                mSetFog = gsm.getMethod("func_187430_a", fogModeCls);
            } catch (Throwable ignored) {
            }
            try {
                mDisableFog = gsm.getMethod("func_179106_n");
            } catch (Throwable ignored) {
            }
            try {
                mSetFogStart = gsm.getMethod("func_179102_b", float.class);
                mSetFogEnd = gsm.getMethod("func_179153_c", float.class);
                mSetFogDensity = gsm.getMethod("func_179095_a", float.class);
            } catch (Throwable ignored) {
            }
            if (mDisableFog == null && !fogWarned) {
                fogWarned = true;
                AgentMod.LOG.warn("E2EE-AGENT StudioHooks: GlStateManager.disableFog (func_179106_n) not found");
            }
        } catch (Throwable t) {
            if (!fogWarned) {
                fogWarned = true;
                AgentMod.LOG.warn("E2EE-AGENT StudioHooks: fog reflection failed: " + t);
            }
        }
    }

    private static void suppressGlFog() {
        resolveFogMethods();
        try {
            if (mSetFog != null && fogModeExp != null) {
                mSetFog.invoke(null, fogModeExp);
            }
            if (mSetFogDensity != null) {
                mSetFogDensity.invoke(null, Float.valueOf(0.0f));
            }
            if (mSetFogStart != null && mSetFogEnd != null) {
                mSetFogStart.invoke(null, Float.valueOf(1_000_000.0f));
                mSetFogEnd.invoke(null, Float.valueOf(2_000_000.0f));
            }
            if (mDisableFog != null) {
                mDisableFog.invoke(null);
            }
        } catch (Throwable ignored) {
        }
    }

    @SubscribeEvent(priority = EventPriority.HIGHEST)
    public void onRenderOverlayPre(RenderGameOverlayEvent.Pre e) {
        if (hideOverlays) {
            e.setCanceled(true);
        }
    }

    @SubscribeEvent(priority = EventPriority.HIGHEST)
    public void onRenderHand(RenderHandEvent e) {
        if (hideOverlays) {
            e.setCanceled(true);
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onFovModifier(EntityViewRenderEvent.FOVModifier e) {
        float fov = overrideFov;
        if (fov > 0.0f) {
            e.setFOV(fov);
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onFogDensity(EntityViewRenderEvent.FogDensity e) {
        if (disableFog) {
            suppressGlFog();
            e.setDensity(0.0f);
            e.setCanceled(true);
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onRenderFog(EntityViewRenderEvent.RenderFogEvent e) {
        if (disableFog) {
            suppressGlFog();
        }
    }

    @SubscribeEvent
    public void onRenderTick(TickEvent.RenderTickEvent e) {
        if (e.phase == TickEvent.Phase.END) {
            renderFrames++;
        }
    }
}
