# 不混淆（minifyEnabled=false）；如未来开启 R8，需保留 OkHttp / org.json / Material 的反射入口。
-keep class com.qiniao.ephemeral.bridge.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**