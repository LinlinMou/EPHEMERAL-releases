package com.qiniao.ephemeral;

import java.nio.file.Files;
import java.nio.file.Path;

public final class UpdateDialogContractHarness {
    public static void main(String[] args) throws Exception {
        String source = new String(Files.readAllBytes(Path.of(args[0])), java.nio.charset.StandardCharsets.UTF_8);
        String updateHandler = section(source, "void onClientUpdate(", "private JSONObject pickAndroidLink(");
        String dialog = section(source, "private void showUpdateDialog(", "private void startApkDownload(");

        require(updateHandler.contains("forceValue instanceof Boolean"),
                "forceUpdate is consumed only as a JSON boolean");
        require(!updateHandler.contains("PREF_SKIP_UPDATE_VERSION"),
                "ignored update versions are not persisted or permanently skipped");
        require(dialog.contains(".setCancelable(!forceUpdate)"),
                "forced update dialogs cannot be canceled by back or outside touch");
        require(dialog.contains("builder.setNegativeButton(\"退出应用\"")
                        && dialog.contains("finishAffinity()"),
                "forced update offers exit");
        require(dialog.contains("builder.setNegativeButton(R.string.update_cancel, null)")
                        && dialog.contains("builder.setNeutralButton(R.string.update_skip, null)"),
                "ordinary update offers cancel and one-push ignore");
        require(!dialog.contains("PREF_SKIP_UPDATE_VERSION"),
                "ignore does not write a persistent skipped-version preference");
        require(dialog.contains("setOnShowListener")
                        && dialog.contains(".setOnClickListener(view ->")
                        && dialog.contains("if (!forceUpdate) prompt.dismiss()"),
                "browser launch does not dismiss forced updates");
        require(dialog.contains("setCanceledOnTouchOutside(!forceUpdate)"),
                "forced update disallows outside cancellation");
        require(updateHandler.contains("clientUpdates.offer(")
                        && updateHandler.contains("updateDialog.dismiss()")
                        && dialog.contains("showPendingClientUpdate()"),
                "queued forced updates replace visible prompts and pending updates are drained");
        System.out.println("Update dialog contract passed (9 checks).");
    }

    private static String section(String source, String start, String end) {
        int from = source.indexOf(start);
        int to = source.indexOf(end, from);
        if (from < 0 || to < 0) {
            throw new AssertionError("Missing source section: " + start);
        }
        return source.substring(from, to);
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    private UpdateDialogContractHarness() {
    }
}
