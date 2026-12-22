package com.qiniao.ephemeral.bridge.util;

import android.os.Build;

/** 设备名（上报与展示用，不参与鉴权）。 */
public final class DeviceInfo {
    private DeviceInfo() {
    }

    public static String name() {
        String manufacturer = safe(Build.MANUFACTURER);
        String model = safe(Build.MODEL);
        if (model.isEmpty()) {
            return "Android";
        }
        if (manufacturer.isEmpty() || model.toLowerCase().startsWith(manufacturer.toLowerCase())) {
            return model;
        }
        return manufacturer + " " + model;
    }

    /** 短型号，用于日志（可读且不会太长） */
    public static String shortModel() {
        String model = safe(Build.MODEL);
        return model.isEmpty() ? "Android" : model;
    }

    private static String safe(String value) {
        return value == null ? "" : value.trim();
    }
}