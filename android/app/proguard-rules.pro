# release 未开启 minify，保留此文件给后续开启混淆时使用。
# JS 桥接方法靠反射暴露给 WebView，混淆时必须保留名字与注解：
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.qiniao.ephemeral.NativeBridge { *; }