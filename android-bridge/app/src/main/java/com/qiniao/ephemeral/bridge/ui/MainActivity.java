package com.qiniao.ephemeral.bridge.ui;

import android.Manifest;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.View;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.button.MaterialButtonToggleGroup;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.materialswitch.MaterialSwitch;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;
import com.qiniao.ephemeral.bridge.R;
import com.qiniao.ephemeral.bridge.core.AccessWizard;
import com.qiniao.ephemeral.bridge.core.BridgeMode;
import com.qiniao.ephemeral.bridge.core.Counters;
import com.qiniao.ephemeral.bridge.core.DeepLink;
import com.qiniao.ephemeral.bridge.core.ForwardSettings;
import com.qiniao.ephemeral.bridge.core.LinkStatus;
import com.qiniao.ephemeral.bridge.core.LogEntry;
import com.qiniao.ephemeral.bridge.core.ManualConfig;
import com.qiniao.ephemeral.bridge.core.PairCode;
import com.qiniao.ephemeral.bridge.core.QuickConfig;
import com.qiniao.ephemeral.bridge.net.BridgeAgent;
import com.qiniao.ephemeral.bridge.service.BridgeService;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.HashMap;

/**
 * 单 Activity：状态卡 + 日志 + 配对 + 方向/对端设置 + 开始/停止 + 电池优化引导。
 *
 * 契约 §7.2 / §11.1 / §11.2。Activity 只是引擎的订阅者：所有网络/中继状态都在
 * {@link BridgeAgent} 与前台服务里。
 */
public final class MainActivity extends AppCompatActivity {
    private static final int REQ_NOTIF = 2001;
    private static final String DEFAULT_BASE = "https://qiniao.us.ci";
    /** v1.4.1：「快速配置 / 详细配置」只是 UI 记忆，不写进 manual 配置本身。 */
    private static final String UI_PREFS = "qiniao_bridge_ui";
    private static final String K_MANUAL_EDITOR = "manual_editor";
    private static final String EDITOR_QUICK = "quick";
    private static final String EDITOR_DETAIL = "detail";

    private final Map<View, ObjectAnimator> pulses = new HashMap<>();
    private BridgeAgent agent;
    private LogAdapter adapter;
    /** v1.3.0：站点更新检查（延迟 4 秒；取消/跳过由它内部的会话集与持久化版本控制） */
    private UpdateController updateController;

    private TextView textVersion;
    private TextView textDevice;
    private TextView textMode;
    private TextView textModeTarget;
    private View dotPlatform;
    private TextView textPlatform;
    private TextView textPlatformTarget;
    private View dotPeer;
    private TextView textPeer;
    private TextView textPeerTarget;
    private TextView textCounters;
    private MaterialCardView cardPairing;
    private TextInputEditText editBase;
    private TextInputEditText editCode;
    private MaterialButton buttonPair;
    private TextView textPairHint;
    private MaterialButtonToggleGroup modeGroup;
    private MaterialButton buttonModeReverse;
    private MaterialButton buttonModeForward;
    private TextView textDirectionHint;
    private View panelReverse;
    private TextInputEditText editPeerUrl;
    private MaterialButton buttonSavePeerUrl;
    private View panelForward;
    private TextInputEditText editListenHost;
    private TextInputEditText editListenPort;
    private TextInputEditText editPeerToken;
    private TextInputLayout inputPeerToken;
    private MaterialButton buttonSaveForward;
    private MaterialButton buttonStartStop;
    private MaterialButton buttonRepair;
    private MaterialButton buttonBattery;
    private TextView textLogCount;
    private RecyclerView listLogs;

    /** v1.4.0 直连模式（manual，契约 v89 §2） */
    private MaterialSwitch switchManual;
    private TextView textManualState;
    private View panelManual;
    private TextInputEditText editManualPlatformUrl;
    private TextInputEditText editManualPlatformToken;
    private TextInputEditText editManualPlatformSelfId;
    private TextInputEditText editManualPeerUrl;
    private TextInputEditText editManualPeerToken;
    private TextInputEditText editManualPeerSelfId;
    private TextInputLayout inputManualPlatformToken;
    private TextInputLayout inputManualPeerToken;
    private MaterialButton buttonManualApply;
    private MaterialButton buttonManualClear;

    /** v1.4.1 快速配置：字段化输入对端腿，应用后仍写回 manual.peer.url / manual.forward.* */
    private MaterialButtonToggleGroup manualEditorGroup;
    private View panelManualQuick;
    private View panelManualDetail;
    private View quickReverseGroup;
    private View quickForwardGroup;
    private MaterialButtonToggleGroup quickSchemeGroup;
    private TextInputEditText editQuickPeerHost;
    private TextInputEditText editQuickPeerPort;
    private TextInputEditText editQuickPeerToken;
    private TextInputEditText editQuickListenHost;
    private TextInputEditText editQuickListenPort;
    private TextInputEditText editQuickListenToken;
    private TextInputLayout inputQuickPeerToken;
    private TextInputLayout inputQuickListenToken;
    private TextView textQuickPreview;
    private TextView textQuickLocalIps;
    /** 当前选中的编辑方式：quick | detail（只存 UI 偏好） */
    private String manualEditor = EDITOR_QUICK;
    private boolean updatingEditor;

    /** v1.4.2 接入向导：tab 跟随方向自动切换，用户手动点过后固定 */
    private ScrollView scrollMain;
    private View cardManual;
    private View manualWizard;
    private MaterialButtonToggleGroup wizardTabGroup;
    private View wizardAstrbotPanel;
    private View wizardMaibotPanel;
    private TextView textWizardAstrbotTarget;
    private TextView textWizardAstrbotToken;
    private TextView textWizardAstrbotSelfId;
    private TextView textWizardMaibotTarget;
    private TextView textWizardMaibotIps;
    private TextView textWizardMaibotToken;
    private MaterialButton buttonWizardCopyTarget;
    private MaterialButton buttonWizardCopyListen;
    private String wizardTab = AccessWizard.TAB_ASTRBOT;
    private boolean wizardPinned;
    private boolean updatingWizardTab;

    private boolean formattingCode;
    private boolean pairBusy;
    private boolean updatingModeToggle;
    /** 手填面板有未应用的改动：此时不要用引擎状态覆盖输入框（避免边填边被重置） */
    private boolean updatingManual;
    private boolean manualDirty;

    private final BridgeAgent.Listener agentListener = new BridgeAgent.Listener() {
        @Override
        public void onStateChanged() {
            render();
        }

        @Override
        public void onLog(LogEntry entry) {
            adapter.append(entry);
            scrollLogsToBottom();
            updateLogCount();
        }

        @Override
        public void onPairingLost(String reason) {
            toast(reason);
            render();
        }

        @Override
        public void onPairingCleared() {
            adapter.setAll(Collections.emptyList());
            updateLogCount();
            render();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        agent = BridgeAgent.get(this);
        bindViews();
        setupLogs();
        setupPairCodeInput();
        setupModeToggle();
        setupManualPanel();
        setupManualEditor();
        setupWizard();

        editBase.setText(DEFAULT_BASE);
        editPeerUrl.setText(agent.peerUrl());
        editListenHost.setText(displayHost(agent.listenHost()));
        editListenPort.setText(String.valueOf(agent.listenPort()));
        updatePeerTokenHint();

        String savedBase = agent.store().getBase();
        if (!savedBase.isEmpty()) {
            editBase.setText(savedBase);
        }

        buttonPair.setOnClickListener(v -> doPair());
        buttonSavePeerUrl.setOnClickListener(v -> savePeerUrl());
        buttonSaveForward.setOnClickListener(v -> saveForwardConfig());
        editListenHost.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                // no-op
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                // no-op
            }

            @Override
            public void afterTextChanged(Editable s) {
                updatePeerTokenHint();
            }
        });
        buttonStartStop.setOnClickListener(v -> toggleRelay());
        buttonRepair.setOnClickListener(v -> confirmRepair());
        buttonBattery.setOnClickListener(v -> requestBatteryExemption());
        buttonManualApply.setOnClickListener(v -> applyManualFromUi());
        buttonManualClear.setOnClickListener(v -> clearManualConfig());

        handleDeepLink(getIntent());
        maybePromptBattery();
        // v1.3.0：启动约 4 秒后检查站点更新（失败静默；不影响配对/中继主流程）
        updateController = new UpdateController(this);
        updateController.startAutoCheck();
        render();
    }

    @Override
    protected void onStart() {
        super.onStart();
        agent.addListener(agentListener);
        adapter.setAll(agent.logs());
        updateLogCount();
        render();
        scrollLogsToBottom();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // v1.3.0：从「安装未知应用」设置页返回后重试一次安装；也顺带续上未完成的下载
        if (updateController != null) {
            updateController.onResume();
        }
    }

    @Override
    protected void onDestroy() {
        if (updateController != null) {
            updateController.destroy();
            updateController = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onStop() {
        agent.removeListener(agentListener);
        super.onStop();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleDeepLink(intent);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions,
                                           @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIF && grantResults.length > 0
                && grantResults[0] != PackageManager.PERMISSION_GRANTED) {
            toast("未授予通知权限：前台服务仍在运行，但通知栏不会显示");
        }
    }

    // ------------------------------------------------------------ 视图 --

    private void bindViews() {
        textVersion = findViewById(R.id.textVersion);
        textDevice = findViewById(R.id.textDevice);
        textMode = findViewById(R.id.textMode);
        textModeTarget = findViewById(R.id.textModeTarget);
        dotPlatform = findViewById(R.id.dotPlatform);
        textPlatform = findViewById(R.id.textPlatform);
        textPlatformTarget = findViewById(R.id.textPlatformTarget);
        dotPeer = findViewById(R.id.dotPeer);
        textPeer = findViewById(R.id.textPeer);
        textPeerTarget = findViewById(R.id.textPeerTarget);
        textCounters = findViewById(R.id.textCounters);
        cardPairing = findViewById(R.id.cardPairing);
        editBase = findViewById(R.id.editBase);
        editCode = findViewById(R.id.editCode);
        buttonPair = findViewById(R.id.buttonPair);
        textPairHint = findViewById(R.id.textPairHint);
        modeGroup = findViewById(R.id.modeGroup);
        buttonModeReverse = findViewById(R.id.buttonModeReverse);
        buttonModeForward = findViewById(R.id.buttonModeForward);
        textDirectionHint = findViewById(R.id.textDirectionHint);
        panelReverse = findViewById(R.id.panelReverse);
        editPeerUrl = findViewById(R.id.editPeerUrl);
        buttonSavePeerUrl = findViewById(R.id.buttonSavePeerUrl);
        panelForward = findViewById(R.id.panelForward);
        editListenHost = findViewById(R.id.editListenHost);
        editListenPort = findViewById(R.id.editListenPort);
        editPeerToken = findViewById(R.id.editPeerToken);
        inputPeerToken = findViewById(R.id.inputPeerToken);
        buttonSaveForward = findViewById(R.id.buttonSaveForward);
        buttonStartStop = findViewById(R.id.buttonStartStop);
        buttonRepair = findViewById(R.id.buttonRepair);
        buttonBattery = findViewById(R.id.buttonBattery);
        textLogCount = findViewById(R.id.textLogCount);
        listLogs = findViewById(R.id.listLogs);

        switchManual = findViewById(R.id.switchManual);
        textManualState = findViewById(R.id.textManualState);
        panelManual = findViewById(R.id.panelManual);
        editManualPlatformUrl = findViewById(R.id.editManualPlatformUrl);
        editManualPlatformToken = findViewById(R.id.editManualPlatformToken);
        editManualPlatformSelfId = findViewById(R.id.editManualPlatformSelfId);
        editManualPeerUrl = findViewById(R.id.editManualPeerUrl);
        editManualPeerToken = findViewById(R.id.editManualPeerToken);
        editManualPeerSelfId = findViewById(R.id.editManualPeerSelfId);
        inputManualPlatformToken = findViewById(R.id.inputManualPlatformToken);
        inputManualPeerToken = findViewById(R.id.inputManualPeerToken);
        buttonManualApply = findViewById(R.id.buttonManualApply);
        buttonManualClear = findViewById(R.id.buttonManualClear);

        manualEditorGroup = findViewById(R.id.manualEditorGroup);
        panelManualQuick = findViewById(R.id.panelManualQuick);
        panelManualDetail = findViewById(R.id.panelManualDetail);
        quickReverseGroup = findViewById(R.id.quickReverseGroup);
        quickForwardGroup = findViewById(R.id.quickForwardGroup);
        quickSchemeGroup = findViewById(R.id.quickSchemeGroup);
        editQuickPeerHost = findViewById(R.id.editQuickPeerHost);
        editQuickPeerPort = findViewById(R.id.editQuickPeerPort);
        editQuickPeerToken = findViewById(R.id.editQuickPeerToken);
        editQuickListenHost = findViewById(R.id.editQuickListenHost);
        editQuickListenPort = findViewById(R.id.editQuickListenPort);
        editQuickListenToken = findViewById(R.id.editQuickListenToken);
        inputQuickPeerToken = findViewById(R.id.inputQuickPeerToken);
        inputQuickListenToken = findViewById(R.id.inputQuickListenToken);
        textQuickPreview = findViewById(R.id.textQuickPreview);
        textQuickLocalIps = findViewById(R.id.textQuickLocalIps);

        scrollMain = findViewById(R.id.scrollMain);
        cardManual = findViewById(R.id.cardManual);
        manualWizard = findViewById(R.id.manualWizard);
        wizardTabGroup = findViewById(R.id.wizardTabGroup);
        wizardAstrbotPanel = findViewById(R.id.wizardAstrbotPanel);
        wizardMaibotPanel = findViewById(R.id.wizardMaibotPanel);
        textWizardAstrbotTarget = findViewById(R.id.textWizardAstrbotTarget);
        textWizardAstrbotToken = findViewById(R.id.textWizardAstrbotToken);
        textWizardAstrbotSelfId = findViewById(R.id.textWizardAstrbotSelfId);
        textWizardMaibotTarget = findViewById(R.id.textWizardMaibotTarget);
        textWizardMaibotIps = findViewById(R.id.textWizardMaibotIps);
        textWizardMaibotToken = findViewById(R.id.textWizardMaibotToken);
        buttonWizardCopyTarget = findViewById(R.id.buttonWizardCopyTarget);
        buttonWizardCopyListen = findViewById(R.id.buttonWizardCopyListen);
    }

    private void setupLogs() {
        adapter = new LogAdapter();
        LinearLayoutManager layoutManager = new LinearLayoutManager(this);
        layoutManager.setStackFromEnd(true);
        listLogs.setLayoutManager(layoutManager);
        listLogs.setAdapter(adapter);
        listLogs.setItemAnimator(null);
    }

    /** 方向切换（§11.1）：反向 = 拨号；正向 = 本机监听。 */
    private void setupModeToggle() {
        modeGroup.addOnButtonCheckedListener((group, checkedId, isChecked) -> {
            if (!isChecked || updatingModeToggle) {
                return;
            }
            String next = checkedId == R.id.buttonModeForward ? BridgeMode.FORWARD : BridgeMode.REVERSE;
            try {
                agent.setMode(next);
            } catch (IllegalArgumentException e) {
                toast(e.getMessage() == null ? "方向切换失败" : e.getMessage());
            }
            render();
        });
    }

    /**
     * v1.4.0 直连面板（契约 v89 §2）：开关控制展开，任何手改先记成「未应用」，
     * 避免引擎状态刷新把正在填的内容覆盖掉。
     */
    private void setupManualPanel() {
        TextWatcher watcher = new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                // no-op
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                // no-op
            }

            @Override
            public void afterTextChanged(Editable editable) {
                if (!updatingManual) {
                    manualDirty = true;
                }
            }
        };
        TextInputEditText[] fields = {
                editManualPlatformUrl, editManualPlatformToken, editManualPlatformSelfId,
                editManualPeerUrl, editManualPeerToken, editManualPeerSelfId,
                editQuickPeerHost, editQuickPeerPort, editQuickPeerToken,
                editQuickListenHost, editQuickListenPort, editQuickListenToken,
        };
        for (TextInputEditText field : fields) {
            field.addTextChangedListener(watcher);
        }

        // 快速预览随时跟手更新（不参与 manualDirty 判定）
        TextWatcher previewWatcher = new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                // no-op
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                // no-op
            }

            @Override
            public void afterTextChanged(Editable editable) {
                updateQuickPreview();
                updateWizard();
            }
        };
        TextInputEditText[] previewFields = {
                editQuickPeerHost, editQuickPeerPort, editQuickPeerToken,
                editQuickListenHost, editQuickListenPort, editQuickListenToken,
                editManualPeerUrl, editManualPeerToken, editManualPlatformSelfId,
        };
        for (TextInputEditText field : previewFields) {
            field.addTextChangedListener(previewWatcher);
        }
        quickSchemeGroup.addOnButtonCheckedListener((group, checkedId, isChecked) -> {
            if (isChecked) {
                updateQuickPreview();
                updateWizard();
            }
        });

        switchManual.setOnCheckedChangeListener((buttonView, isChecked) -> {
            if (updatingManual) {
                return;
            }
            manualDirty = true;
            panelManual.setVisibility(isChecked ? View.VISIBLE : View.GONE);
            updateQuickPreview();
            updateWizard();
        });
    }

    /**
     * v1.4.1：快速 / 详细两种对端腿输入方式。切换本身不改配置，只把当前值搬来搬去：
     *  - 快速 → 详细：把快速字段拼出的 URL 填进地址框；
     *  - 详细 → 快速：尝试反解 URL；路径不是 `/ws`（或带查询参数）时给提示并留在详细配置，
     *    **绝不吞掉原 URL**。
     */
    private void setupManualEditor() {
        SharedPreferences ui = getSharedPreferences(UI_PREFS, MODE_PRIVATE);
        manualEditor = EDITOR_DETAIL.equals(ui.getString(K_MANUAL_EDITOR, ""))
                ? EDITOR_DETAIL : EDITOR_QUICK;
        applyEditorSelection(manualEditor);

        manualEditorGroup.addOnButtonCheckedListener((group, checkedId, isChecked) -> {
            if (!isChecked || updatingEditor) {
                return;
            }
            String next = checkedId == R.id.buttonManualDetail ? EDITOR_DETAIL : EDITOR_QUICK;
            if (next.equals(manualEditor)) {
                return;
            }
            if (!switchManualEditor(next)) {
                // 无法安全切换（地址反解不了/路径自定义）：把按钮拨回原来的选择
                applyEditorSelection(manualEditor);
                return;
            }
            manualEditor = next;
            getSharedPreferences(UI_PREFS, MODE_PRIVATE).edit()
                    .putString(K_MANUAL_EDITOR, next).apply();
            applyEditorSelection(next);
        });
    }

    /**
     * v1.4.2 接入向导（契约 §8.3）：两个 tab 只切换文案，不写配置；
     * 用户手动点过 tab 后 {@code wizardPinned=true}，方向再变也不自动切。
     */
    private void setupWizard() {
        wizardTabGroup.addOnButtonCheckedListener((group, checkedId, isChecked) -> {
            if (!isChecked || updatingWizardTab) {
                return;
            }
            wizardPinned = true;
            wizardTab = checkedId == R.id.buttonWizardMaibot
                    ? AccessWizard.TAB_MAIBOT : AccessWizard.TAB_ASTRBOT;
            applyWizardTab();
        });
        buttonWizardCopyTarget.setOnClickListener(v -> copyWizardTarget(false));
        buttonWizardCopyListen.setOnClickListener(v -> copyWizardTarget(true));
    }

    /** @return false = 切换被拒绝（已给用户中文提示），调用方保持原选择 */
    private boolean switchManualEditor(String next) {
        boolean forward = BridgeMode.isForward(agent.mode());
        if (EDITOR_DETAIL.equals(next)) {
            if (!forward) {
                return fillDetailUrlFromQuick();
            }
            return true;
        }
        if (!forward) {
            return fillQuickFromDetail();
        }
        return true;
    }

    /** 快速 → 详细：用快速字段生成 `<scheme>://<host>:<port>/ws` 填进地址框。 */
    private boolean fillDetailUrlFromQuick() {
        String host = textOf(editQuickPeerHost);
        if (host.isEmpty()) {
            // 还没填快速字段：保留详细地址框里已有的内容
            return true;
        }
        int port;
        try {
            port = ForwardSettings.parsePort(textOf(editQuickPeerPort));
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "端口不正确" : e.getMessage());
            return false;
        }
        String url;
        try {
            url = QuickConfig.buildReverseUrl(selectedScheme(), host, port);
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "对端地址不正确" : e.getMessage());
            return false;
        }
        setTextIfDifferent(editManualPeerUrl, url);
        manualDirty = true;
        return true;
    }

    /**
     * 详细 → 快速：反解地址。路径/参数不是快速配置能表达的，就留在详细配置并提示
     * （不丢配置）；无法反解时同样留在详细配置。
     */
    private boolean fillQuickFromDetail() {
        String url = textOf(editManualPeerUrl);
        if (url.isEmpty()) {
            updatingManual = true;
            setTextIfDifferent(editQuickPeerHost, "");
            setTextIfDifferent(editQuickPeerPort, String.valueOf(QuickConfig.DEFAULT_REVERSE_PORT));
            checkScheme(QuickConfig.SCHEME_WS);
            updatingManual = false;
            return true;
        }
        QuickConfig.Reverse parsed = QuickConfig.parseReverse(url);
        if (!parsed.parsed) {
            toast((parsed.error.isEmpty() ? "对端地址无法反解" : parsed.error)
                    + "，请继续用详细配置");
            return false;
        }
        if (parsed.customPath) {
            toast(parsed.customReason);
            return false;
        }
        updatingManual = true;
        setTextIfDifferent(editQuickPeerHost, parsed.host);
        setTextIfDifferent(editQuickPeerPort, String.valueOf(parsed.port));
        checkScheme(parsed.scheme);
        updatingManual = false;
        return true;
    }

    private void applyEditorSelection(String editor) {
        updatingEditor = true;
        manualEditorGroup.check(EDITOR_DETAIL.equals(editor)
                ? R.id.buttonManualDetail : R.id.buttonManualQuick);
        updatingEditor = false;
        boolean quick = !EDITOR_DETAIL.equals(editor);
        boolean forward = BridgeMode.isForward(agent.mode());
        panelManualQuick.setVisibility(quick ? View.VISIBLE : View.GONE);
        panelManualDetail.setVisibility(quick ? View.GONE : View.VISIBLE);
        quickReverseGroup.setVisibility(quick && !forward ? View.VISIBLE : View.GONE);
        quickForwardGroup.setVisibility(quick && forward ? View.VISIBLE : View.GONE);
        updateQuickPreview();
        updateWizard();
    }

    private String selectedScheme() {
        return quickSchemeGroup.getCheckedButtonId() == R.id.buttonQuickWss
                ? QuickConfig.SCHEME_WSS : QuickConfig.SCHEME_WS;
    }

    private void checkScheme(String scheme) {
        quickSchemeGroup.check(QuickConfig.SCHEME_WSS.equalsIgnoreCase(scheme)
                ? R.id.buttonQuickWss : R.id.buttonQuickWs);
    }

    /** 快速字段回填：reverse 从 manual.peer.url 反解；forward 直接用 manual.forward.*。 */
    private void renderQuickFields(ManualConfig.State state) {
        if (BridgeMode.isForward(state.mode)) {
            setTextIfDifferent(editQuickListenHost, displayHost(state.forward.host));
            setTextIfDifferent(editQuickListenPort, String.valueOf(state.forward.port));
            return;
        }
        QuickConfig.Reverse parsed = QuickConfig.parseReverse(state.peer.url);
        if (parsed.matchesQuickForm()) {
            setTextIfDifferent(editQuickPeerHost, parsed.host);
            setTextIfDifferent(editQuickPeerPort, String.valueOf(parsed.port));
            checkScheme(parsed.scheme);
        } else if (state.peer.url.isEmpty()) {
            if (textOf(editQuickPeerPort).isEmpty()) {
                setTextIfDifferent(editQuickPeerPort,
                        String.valueOf(QuickConfig.DEFAULT_REVERSE_PORT));
            }
            checkScheme(QuickConfig.SCHEME_WS);
        }
        // 其它情况（自定义路径）：保留用户正在看的字段，切回快速时会被拦下并提示
    }

    /** 实时预览：反向「将连接 …」；正向「对端请连 …」（监听 0.0.0.0 时列出本机 IPv4）。 */
    private void updateQuickPreview() {
        if (textQuickPreview == null
                || panelManual.getVisibility() != View.VISIBLE
                || panelManualQuick.getVisibility() != View.VISIBLE) {
            // 快速区块没展开时不算预览（避免隐藏状态下枚举网卡）
            return;
        }
        boolean forward = BridgeMode.isForward(agent.mode());
        if (!forward) {
            String host = textOf(editQuickPeerHost);
            if (host.isEmpty()) {
                textQuickPreview.setText("填写对端监听的 IP/域名后，这里显示将连接的地址");
                textQuickLocalIps.setVisibility(View.GONE);
                return;
            }
            int port;
            try {
                port = ForwardSettings.parsePort(textOf(editQuickPeerPort));
            } catch (IllegalArgumentException e) {
                textQuickPreview.setText(e.getMessage() == null ? "端口不正确" : e.getMessage());
                textQuickLocalIps.setVisibility(View.GONE);
                return;
            }
            try {
                textQuickPreview.setText("将连接 "
                        + QuickConfig.buildReverseUrl(selectedScheme(), host, port));
            } catch (IllegalArgumentException e) {
                textQuickPreview.setText(e.getMessage() == null ? "对端地址不正确" : e.getMessage());
            }
            textQuickLocalIps.setVisibility(View.GONE);
            return;
        }

        String hostText = textOf(editQuickListenHost);
        if (!ForwardSettings.isValidListenHost(hostText)) {
            textQuickPreview.setText("监听地址不合法：只支持 127.0.0.1、0.0.0.0/all 或本机具体 IPv4");
            textQuickLocalIps.setVisibility(View.GONE);
            return;
        }
        int port;
        try {
            port = ForwardSettings.parsePort(textOf(editQuickListenPort));
        } catch (IllegalArgumentException e) {
            textQuickPreview.setText(e.getMessage() == null ? "端口不正确" : e.getMessage());
            textQuickLocalIps.setVisibility(View.GONE);
            return;
        }
        String host = ForwardSettings.normalizeHost(hostText);
        if (ForwardSettings.HOST_ALL.equals(host)) {
            textQuickPreview.setText("对端请连 ws://<本机 IPv4>:" + port + "（监听 0.0.0.0）");
            List<String> urls = localIpv4Urls(port);
            if (urls.isEmpty()) {
                textQuickLocalIps.setText("未找到本机 IPv4（可能未连接 WiFi / 热点）");
            } else {
                textQuickLocalIps.setText("本机可连："
                        + TextUtils.join("、", urls) + "（长按可复制）");
            }
            textQuickLocalIps.setVisibility(View.VISIBLE);
        } else {
            textQuickPreview.setText("对端请连 ws://"
                    + ForwardSettings.bindAddress(host) + ":" + port);
            textQuickLocalIps.setVisibility(View.GONE);
        }
    }

    private static List<String> localIpv4Urls(int port) {
        List<String> urls = new ArrayList<>();
        LinkedHashSet<String> seen = new LinkedHashSet<>();
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback()) {
                    continue;
                }
                for (InetAddress address : Collections.list(nif.getInetAddresses())) {
                    if (address instanceof Inet4Address && !address.isLoopbackAddress()
                            && !address.isLinkLocalAddress()) {
                        String ip = address.getHostAddress();
                        if (ip != null && !ip.isEmpty() && seen.add(ip)) {
                            urls.add("ws://" + ip + ":" + port);
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
            // 枚举网卡失败：UI 只显示占位提示，不影响配置
        }
        return urls;
    }

    // ------------------------------------------------------ 接入向导（§8.3） --

    /** 向导刷新入口：面板没展开时不算预览（避免隐藏状态下枚举网卡）。 */
    private void updateWizard() {
        if (manualWizard == null || panelManual.getVisibility() != View.VISIBLE) {
            return;
        }
        wizardTab = AccessWizard.resolveTab(wizardPinned, wizardTab, agent.mode());
        applyWizardTab();
    }

    /** 同步 tab 按钮与两个面板的可见性，再刷新实时值。 */
    private void applyWizardTab() {
        updatingWizardTab = true;
        wizardTabGroup.check(AccessWizard.TAB_MAIBOT.equals(wizardTab)
                ? R.id.buttonWizardMaibot : R.id.buttonWizardAstrbot);
        updatingWizardTab = false;
        boolean maibot = AccessWizard.TAB_MAIBOT.equals(wizardTab);
        wizardAstrbotPanel.setVisibility(maibot ? View.GONE : View.VISIBLE);
        wizardMaibotPanel.setVisibility(maibot ? View.VISIBLE : View.GONE);
        renderWizardValues();
    }

    /** 实时值全部取自当前快速配置输入（改一下就更新）；token 只显示状态。 */
    private void renderWizardValues() {
        ManualConfig.State state = agent.manualState();

        String target = currentReverseTarget();
        textWizardAstrbotTarget.setText(target.isEmpty()
                ? getString(R.string.wizard_target_empty) : target);
        boolean peerTokenSet = !textOf(editQuickPeerToken).isEmpty()
                || !textOf(editManualPeerToken).isEmpty() || state.peer.tokenSet;
        textWizardAstrbotToken.setText(AccessWizard.reverseTokenHint(peerTokenSet));

        String selfId = textOf(editManualPlatformSelfId);
        if (selfId.isEmpty()) {
            selfId = state.platform.selfId;
        }
        if (selfId.isEmpty()) {
            selfId = agent.botId();
        }
        textWizardAstrbotSelfId.setText(AccessWizard.selfIdHint(selfId));

        String listenHost = currentListenHost();
        String listenPort = currentListenPort();
        List<String> urls = ForwardSettings.HOST_ALL.equals(ForwardSettings.normalizeHost(listenHost))
                ? currentListenUrls() : Collections.emptyList();
        String listen = AccessWizard.listenTarget(listenHost, listenPort, urls);
        textWizardMaibotTarget.setText(listen.isEmpty()
                ? getString(R.string.wizard_listen_empty) : listen);
        boolean bridgeTokenSet = !textOf(editQuickListenToken).isEmpty()
                || state.forward.peerTokenSet;
        boolean exposed = !ForwardSettings.HOST_LOOPBACK.equals(
                ForwardSettings.normalizeHost(listenHost));
        textWizardMaibotToken.setText(AccessWizard.listenTokenHint(bridgeTokenSet, exposed));

        if (ForwardSettings.HOST_ALL.equals(ForwardSettings.normalizeHost(listenHost))) {
            if (urls.isEmpty()) {
                textWizardMaibotIps.setText("未找到本机 IPv4（可能未连接 WiFi / 热点）");
            } else {
                textWizardMaibotIps.setText("本机可连：" + TextUtils.join("、", urls));
            }
            textWizardMaibotIps.setVisibility(View.VISIBLE);
        } else {
            textWizardMaibotIps.setVisibility(View.GONE);
        }
    }

    /**
     * 向导里的反向地址：快速编辑器下以快速字段为准（改一下就更新）；
     * 详细编辑器下以手写 URL 为准，避免显示快速里残留的旧值。
     */
    private String currentReverseTarget() {
        if (EDITOR_DETAIL.equals(manualEditor)) {
            return textOf(editManualPeerUrl);
        }
        return AccessWizard.reverseTarget(selectedScheme(), textOf(editQuickPeerHost),
                textOf(editQuickPeerPort), textOf(editManualPeerUrl));
    }

    private String currentListenHost() {
        String typed = textOf(editQuickListenHost);
        return typed.isEmpty() ? displayHost(agent.manualState().forward.host) : typed;
    }

    private String currentListenPort() {
        String typed = textOf(editQuickListenPort);
        return typed.isEmpty() ? String.valueOf(agent.manualState().forward.port) : typed;
    }

    private List<String> currentListenUrls() {
        try {
            return localIpv4Urls(ForwardSettings.parsePort(currentListenPort()));
        } catch (IllegalArgumentException e) {
            return Collections.emptyList();
        }
    }

    /** 复制向导里的地址：只复制 URL，token 永不进剪贴板、也不回显。 */
    private void copyWizardTarget(boolean listen) {
        String text;
        if (listen) {
            text = AccessWizard.listenTarget(currentListenHost(), currentListenPort(),
                    currentListenUrls());
            if (!AccessWizard.isCopyable(text)) {
                toast("没有可直接复制的地址：请先填监听 IP，或连接 WiFi 后重试");
                return;
            }
        } else {
            text = currentReverseTarget();
            if (text.isEmpty()) {
                toast("先在上面填好对端地址再复制");
                return;
            }
        }
        if (AccessWizard.hasQueryToken(text)) {
            // 详细地址可能把 token 写在 ?access_token= 里：宁可拒绝复制，也不让 token 进剪贴板
            toast("地址里带有 token 参数，已拒绝复制（避免 token 进剪贴板）");
            return;
        }
        ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (clipboard == null) {
            toast("剪贴板不可用，请手动抄写：" + text);
            return;
        }
        clipboard.setPrimaryClip(ClipData.newPlainText("栖鸟桥接入地址", text));
        toast("已复制地址");
    }

    /** 存储值（loopback/all）→ 输入框里更好读的绑定地址。 */
    private static String displayHost(String host) {
        return ForwardSettings.bindAddress(host);
    }

    /**
     * 配对码自动分组：输入 "abcd efgh jkmn" 会变成 "ABCD-EFGH-JKMN"，
     * 并且 Crockford 易混淆字符（O→0、I/L→1）就地纠正。
     */
    private void setupPairCodeInput() {
        editCode.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                // no-op
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                // no-op
            }

            @Override
            public void afterTextChanged(Editable editable) {
                if (formattingCode) {
                    return;
                }
                String cleaned = PairCode.clean(editable.toString());
                if (cleaned.length() > PairCode.LENGTH) {
                    cleaned = cleaned.substring(0, PairCode.LENGTH);
                }
                String grouped = PairCode.group(cleaned);
                if (!grouped.contentEquals(editable)) {
                    formattingCode = true;
                    editable.replace(0, editable.length(), grouped);
                    formattingCode = false;
                }
            }
        });
    }

    private void render() {
        boolean paired = agent.isPaired();
        boolean forward = BridgeMode.isForward(agent.mode());
        boolean manual = agent.isManualEnabled();
        ManualConfig.State manualState = agent.manualState();

        cardPairing.setVisibility(paired ? View.GONE : View.VISIBLE);
        buttonStartStop.setEnabled(agent.canStart());
        buttonRepair.setEnabled(paired);
        buttonStartStop.setText(agent.isRunning() ? R.string.action_stop : R.string.action_start);

        textDevice.setText(paired ? agent.deviceName()
                : (manual ? getString(R.string.manual_device) : getString(R.string.unpaired)));
        textVersion.setText(String.format(Locale.US, "v%s · Android%s", agent.version(),
                agent.isSecureStorage() ? "" : " · 存储降级"));

        // 方向
        updatingModeToggle = true;
        modeGroup.check(forward ? R.id.buttonModeForward : R.id.buttonModeReverse);
        updatingModeToggle = false;
        textMode.setText(agent.modeLabel());
        textModeTarget.setText(agent.peerTarget());
        panelReverse.setVisibility(forward ? View.GONE : View.VISIBLE);
        panelForward.setVisibility(forward ? View.VISIBLE : View.GONE);

        // 平台腿（manual 时配对信息可以为空，只看手填平台地址）
        LinkStatus platform = agent.platformStatus();
        if (agent.hasPlatformConfig()) {
            textPlatform.setText(stateText(platform));
            textPlatformTarget.setText(agent.gatewayHost());
        } else {
            textPlatform.setText(manual ? "直连配置不完整" : getString(R.string.unpaired));
            textPlatformTarget.setText("");
        }
        setDot(dotPlatform, colorFor(platform.state), isPending(platform.state));

        // 对端腿（反向=上游；正向=监听器/连入者）
        LinkStatus peer = agent.peerStatus();
        textPeer.setText(stateText(peer));
        textPeerTarget.setText(peerTargetText(forward));
        setDot(dotPeer, colorFor(peer.state), isPending(peer.state));

        Counters counters = agent.counters();
        textCounters.setText(String.format(Locale.US,
                "收 %d / 发 %d 帧 · 丢弃 %d · 错误 %d",
                counters.fromPeerFrames(), counters.toPeerFrames(),
                counters.dropped(), counters.errors()));

        if (!editPeerUrl.hasFocus()) {
            String current = agent.peerUrl();
            Editable text = editPeerUrl.getText();
            if (text == null || !current.contentEquals(text)) {
                editPeerUrl.setText(current);
            }
        }
        if (!editListenPort.hasFocus()) {
            String current = String.valueOf(agent.listenPort());
            Editable text = editListenPort.getText();
            if (text == null || !current.contentEquals(text)) {
                editListenPort.setText(current);
            }
        }
        if (!editListenHost.hasFocus()) {
            String current = displayHost(agent.listenHost());
            Editable text = editListenHost.getText();
            if (text == null || !current.contentEquals(text)) {
                editListenHost.setText(current);
            }
        }
        renderManual(manualState);

        textPairHint.setVisibility(paired ? View.GONE : View.VISIBLE);
        updateLogCount();
    }

    /** 直连面板回填：url/selfId 走输入框，token 只显示「已设置/未设置」（契约 §2 规则 2）。 */
    private void renderManual(ManualConfig.State state) {
        updatingManual = true;
        if (!manualDirty) {
            switchManual.setChecked(state.enabled);
            setTextIfDifferent(editManualPlatformUrl, state.platform.url);
            setTextIfDifferent(editManualPlatformSelfId, state.platform.selfId);
            setTextIfDifferent(editManualPeerUrl, state.peer.url);
            setTextIfDifferent(editManualPeerSelfId, state.peer.selfId);
            renderQuickFields(state);
        }
        panelManual.setVisibility(switchManual.isChecked() ? View.VISIBLE : View.GONE);
        updatingManual = false;

        if (!state.enabled) {
            textManualState.setText("未启用：仍按配对信息连接");
        } else if (!agent.canStart()) {
            textManualState.setText("已启用，但配置不完整（需要平台地址"
                    + (BridgeMode.isForward(agent.mode()) ? "" : "与对端地址") + "）");
        } else {
            textManualState.setText("已启用：按手填配置连接");
        }
        inputManualPlatformToken.setHelperText(state.platform.tokenSet
                ? "已设置（留空则不修改）" : "未设置（可选）");
        inputManualPeerToken.setHelperText(state.peer.tokenSet
                ? "已设置（留空则不修改）" : "未设置（可选）");
        inputQuickPeerToken.setHelperText(state.peer.tokenSet
                ? "已设置（留空则不修改）" : "未设置（可选）");
        inputQuickListenToken.setHelperText(state.forward.peerTokenSet
                ? "已设置（留空则不修改）" : ForwardSettings.tokenRequired(state.forward.host)
                ? "监听 0.0.0.0 时必填" : "未设置（可选）");
        // 已存地址是快速配置表达不了的形态（自定义路径/参数）时，强制用详细配置，
        // 避免切到快速后「应用」把原 URL 改写成 /ws。
        if (!manualDirty && BridgeMode.REVERSE.equals(state.mode)
                && !state.peer.url.isEmpty()
                && !QuickConfig.parseReverse(state.peer.url).matchesQuickForm()) {
            manualEditor = EDITOR_DETAIL;
        }
        // 方向切换 / 首次渲染后同步快速区块的可见性与预览
        applyEditorSelection(manualEditor);
    }

    private void setTextIfDifferent(TextInputEditText edit, String value) {
        String next = value == null ? "" : value;
        Editable current = edit.getText();
        if (current == null || !next.contentEquals(current)) {
            edit.setText(next);
        }
    }

    /** 正向已连入时把 peer_remote / X-Self-ID 显示在对端腿下面（§11.4）。 */
    private String peerTargetText(boolean forward) {
        String target = agent.peerTarget();
        if (!forward) {
            return target;
        }
        String remote = agent.peerRemote();
        if (remote == null || remote.isEmpty()) {
            return target;
        }
        String selfId = agent.peerSelfId();
        if (selfId == null || selfId.isEmpty()) {
            return target + " ← " + remote;
        }
        return target + " ← " + remote + " · X-Self-ID " + selfId;
    }

    private void updateLogCount() {
        textLogCount.setText(String.format(Locale.US, "%d / %d", adapter.size(), BridgeAgent.MAX_LOGS));
    }

    private void updatePeerTokenHint() {
        boolean configured = agent.peerTokenConfigured();
        boolean allowAll = ForwardSettings.HOST_ALL.equals(
                ForwardSettings.normalizeHost(textOf(editListenHost)));
        String hint;
        if (allowAll) {
            hint = configured
                    ? "监听 0.0.0.0 必填；已保存（留空则保持不变）"
                    : "监听 0.0.0.0 必填；对端用 Authorization: Bearer 或 ?access_token= 携带";
        } else {
            hint = configured ? "可选；已保存（留空则保持不变）" : "可选（仅本机监听时通常不需要）";
        }
        inputPeerToken.setHelperText(hint);
    }

    private boolean isPending(String state) {
        return LinkStatus.CONNECTING.equals(state)
                || LinkStatus.RETRYING.equals(state)
                || LinkStatus.LISTENING.equals(state);
    }

    private int colorFor(String state) {
        if (LinkStatus.OPEN.equals(state)) {
            return Color.parseColor("#B7D47F");
        }
        if (isPending(state)) {
            return Color.parseColor("#E8B15E");
        }
        if (LinkStatus.CLOSED.equals(state)) {
            return Color.parseColor("#E8695E");
        }
        return Color.parseColor("#6B7280");
    }

    private String stateText(LinkStatus status) {
        if (LinkStatus.OPEN.equals(status.state)) {
            return "已连接";
        }
        if (LinkStatus.CONNECTING.equals(status.state)) {
            return "连接中…";
        }
        if (LinkStatus.RETRYING.equals(status.state)) {
            long seconds = status.retryInMs == null ? 0 : Math.max(1, status.retryInMs / 1000);
            return "重连中（" + seconds + "s）";
        }
        if (LinkStatus.LISTENING.equals(status.state)) {
            return "监听中（等待对端）";
        }
        if (LinkStatus.CLOSED.equals(status.state)) {
            return "已断开";
        }
        return "未开始";
    }

    /** 状态点：open=绿、等待=橙（呼吸）、断开=红、未开始=灰。 */
    private void setDot(View dot, int color, boolean pulse) {
        dot.setBackgroundTintList(ColorStateList.valueOf(color));
        ObjectAnimator existing = pulses.remove(dot);
        if (existing != null) {
            existing.cancel();
        }
        dot.setAlpha(1f);
        if (!pulse) {
            return;
        }
        ObjectAnimator animator = ObjectAnimator.ofFloat(dot, "alpha", 1f, 0.25f, 1f);
        animator.setDuration(1500L);
        animator.setRepeatCount(ValueAnimator.INFINITE);
        animator.start();
        pulses.put(dot, animator);
    }

    private void scrollLogsToBottom() {
        if (adapter.size() > 0) {
            listLogs.scrollToPosition(adapter.size() - 1);
        }
    }

    // ------------------------------------------------------------ 动作 --

    private void doPair() {
        if (pairBusy) {
            return;
        }
        Editable codeText = editCode.getText();
        String code = PairCode.clean(codeText == null ? "" : codeText.toString());
        if (!PairCode.isValid(code)) {
            toast("配对码需要 12 位（XXXX-XXXX-XXXX）");
            return;
        }
        doPair(code);
    }

    private void doPair(final String code) {
        if (pairBusy) {
            return;
        }
        Editable baseText = editBase.getText();
        String base = baseText == null ? "" : baseText.toString().trim();
        pairBusy = true;
        buttonPair.setEnabled(false);
        buttonPair.setText("配对中…");
        agent.pair(code, base, new BridgeAgent.PairCallback() {
            @Override
            public void onSuccess() {
                pairBusy = false;
                buttonPair.setEnabled(true);
                buttonPair.setText(R.string.pair_action);
                editCode.setText("");
                // 配对成功后引擎已把平台腿写进直连配置并重连；这里只负责把界面带到配置页
                manualDirty = false;
                wizardPinned = false;
                ensureNotificationPermission();
                BridgeService.start(MainActivity.this);
                render();
                openConfigPage(null);
                toast("已配对，配置页会自动打开");
                showPairWizardHint();
            }

            @Override
            public void onError(String message) {
                pairBusy = false;
                buttonPair.setEnabled(true);
                buttonPair.setText(R.string.pair_action);
                toast(message);
                render();
            }
        });
    }

    private void savePeerUrl() {
        Editable text = editPeerUrl.getText();
        String url = text == null ? "" : text.toString().trim();
        try {
            agent.setPeerUrl(url);
            toast("上游地址已保存");
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "地址格式不正确" : e.getMessage());
            return;
        }
        render();
    }

    private void saveForwardConfig() {
        String host = textOf(editListenHost);
        Editable portText = editListenPort.getText();
        String port = portText == null ? "" : portText.toString().trim();
        Editable tokenText = editPeerToken.getText();
        String typedToken = tokenText == null ? "" : tokenText.toString().trim();
        // 输入框留空 = 保持已保存的 Token（Agent 侧 null 语义）
        String token = typedToken.isEmpty() ? null : typedToken;
        try {
            agent.setForwardConfig(host, port, token);
            editPeerToken.setText("");
            updatePeerTokenHint();
            toast("监听设置已保存");
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "监听设置不正确" : e.getMessage());
            return;
        }
        render();
    }

    /**
     * 直连模式「应用并连接」（契约 §2 规则 5：保存后立即重连）。
     *
     * token 输入框留空 = 保持已保存的 Token（契约 §4 的 undefined 语义）；要清掉整段配置用「清除」。
     */
    private void applyManualFromUi() {
        boolean quick = !EDITOR_DETAIL.equals(manualEditor);
        boolean forward = BridgeMode.isForward(agent.mode());
        ManualConfig patch = new ManualConfig();
        patch.enabled = switchManual.isChecked();
        patch.platform.url = textOf(editManualPlatformUrl);
        patch.platform.selfId = textOf(editManualPlatformSelfId);
        String platformToken = textOf(editManualPlatformToken);
        if (!platformToken.isEmpty()) {
            patch.platform.token = platformToken;
        }

        if (quick && forward) {
            // 正向快速配置：本机监听 IP + 端口 + 桥 Token（可选）。
            // host 原样交给 applyManual 校验：非法时由 core 抛 listen_host_invalid。
            String hostText = textOf(editQuickListenHost);
            int port;
            try {
                port = ForwardSettings.parsePort(textOf(editQuickListenPort));
            } catch (IllegalArgumentException e) {
                toast(e.getMessage() == null ? "端口不正确" : e.getMessage());
                return;
            }
            patch.forward.host = hostText;
            patch.forward.port = port;
            String listenToken = textOf(editQuickListenToken);
            if (!listenToken.isEmpty()) {
                patch.forward.peerToken = listenToken;
            }
        } else if (quick) {
            // 反向快速配置：对端监听 IP/域名 + 端口 + ws/wss + 对端 token（可选）→ 拼 URL
            int port;
            try {
                port = ForwardSettings.parsePort(textOf(editQuickPeerPort));
            } catch (IllegalArgumentException e) {
                toast(e.getMessage() == null ? "端口不正确" : e.getMessage());
                return;
            }
            String url;
            try {
                url = QuickConfig.buildReverseUrl(selectedScheme(),
                        textOf(editQuickPeerHost), port);
            } catch (IllegalArgumentException e) {
                toast(e.getMessage() == null ? "对端地址不正确" : e.getMessage());
                return;
            }
            patch.peer.url = url;
            String peerToken = textOf(editQuickPeerToken);
            if (!peerToken.isEmpty()) {
                patch.peer.token = peerToken;
            }
        } else {
            patch.peer.url = textOf(editManualPeerUrl);
            patch.peer.selfId = textOf(editManualPeerSelfId);
            String peerToken = textOf(editManualPeerToken);
            if (!peerToken.isEmpty()) {
                patch.peer.token = peerToken;
            }
        }

        try {
            agent.applyManual(patch);
        } catch (ManualConfig.InvalidConfig e) {
            toast(e.getMessage() == null ? "直连配置不正确" : e.getMessage());
            return;
        } catch (RuntimeException e) {
            toast("直连配置应用失败");
            return;
        }
        editManualPlatformToken.setText("");
        editManualPeerToken.setText("");
        editQuickPeerToken.setText("");
        editQuickListenToken.setText("");
        manualDirty = false;
        if (agent.isManualEnabled()) {
            ensureNotificationPermission();
            BridgeService.start(this);
            toast(agent.canStart() ? "直连配置已应用，正在连接" : "直连配置已保存，但还缺少地址");
        } else {
            BridgeService.stop(this);
            toast("已关闭直连模式");
        }
        render();
    }

    /** 清除手填配置、断开并回到配对态（契约 §4 `bridge:clear-manual`）。 */
    private void clearManualConfig() {
        agent.clearManual();
        editManualPlatformToken.setText("");
        editManualPeerToken.setText("");
        editQuickPeerToken.setText("");
        editQuickListenToken.setText("");
        manualDirty = false;
        BridgeService.stop(this);
        render();
        toast("直连配置已清除");
    }

    private static String textOf(TextInputEditText edit) {
        Editable text = edit.getText();
        return text == null ? "" : text.toString().trim();
    }

    private void toggleRelay() {
        if (agent.isRunning()) {
            BridgeService.stop(this);
            agent.stop("用户停止");
            render();
            return;
        }
        // 运行前把当前面板内容落库，避免用户改了没点保存
        try {
            if (BridgeMode.isForward(agent.mode())) {
                String host = textOf(editListenHost);
                Editable portText = editListenPort.getText();
                String port = portText == null ? "" : portText.toString().trim();
                Editable tokenText = editPeerToken.getText();
                String typedToken = tokenText == null ? "" : tokenText.toString().trim();
                String token = typedToken.isEmpty() ? null : typedToken;
                agent.setForwardConfig(host, port, token);
                editPeerToken.setText("");
            } else {
                Editable text = editPeerUrl.getText();
                agent.setPeerUrl(text == null ? "" : text.toString().trim());
            }
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "设置不正确" : e.getMessage());
            return;
        }
        ensureNotificationPermission();
        BridgeService.start(this);
        toast("正在启动中继");
        render();
    }

    private void confirmRepair() {
        new MaterialAlertDialogBuilder(this)
                .setTitle(R.string.repair_title)
                .setMessage(R.string.repair_message)
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.repair_confirm, (dialog, which) -> {
                    BridgeService.stop(MainActivity.this);
                    toast("正在通知服务端删除配对记录…");
                    agent.unpairWithServer("用户重新配对", (serverDeleted, message) -> {
                        render();
                        if (serverDeleted) {
                            toast("已通知服务端删除配对记录，本地已解除配对");
                        } else {
                            toast("本地已解除，服务端记录可能仍在（可稍后在桥页面撤销）");
                        }
                    });
                })
                .show();
    }

    private void requestBatteryExemption() {
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Throwable t) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Throwable ignored) {
                toast("无法打开电池优化设置，请到系统设置里手动允许后台运行");
            }
        }
    }

    /** 首次启动弹一次（可跳过）；契约 §7.2。 */
    private void maybePromptBattery() {
        if (agent.store().isBatteryPrompted()) {
            return;
        }
        agent.store().setBatteryPrompted();
        new MaterialAlertDialogBuilder(this)
                .setTitle(R.string.battery_title)
                .setMessage(R.string.battery_message)
                .setNegativeButton(R.string.battery_later, null)
                .setPositiveButton(R.string.battery_go, (dialog, which) -> requestBatteryExemption())
                .show();
    }

    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this,
                    new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
        }
    }

    /** 配对成功的一次性向导提示（契约 §8.2：配置页自动打开 + 告诉用户去填 AstrBot / MaiBot）。 */
    private void showPairWizardHint() {
        new MaterialAlertDialogBuilder(this)
                .setTitle("配对成功")
                .setMessage("已配对，配置页会自动打开。\n按接入向导填好 AstrBot / MaiBot 的对端配置即可。")
                .setPositiveButton("开始配置", null)
                .show();
    }

    /**
     * 打开配置页（Android 只有一页：展开直连卡片 + 滚到接入向导）。
     * 深链 `qiniao-bridge://config` 与配对成功共用；只动界面，不改任何配置。
     *
     * @param requestedTab 深链给的 tab（astrbot / maibot），空 = 按当前方向自动选
     */
    private void openConfigPage(String requestedTab) {
        if (AccessWizard.isTab(requestedTab)) {
            wizardPinned = true;
            wizardTab = AccessWizard.normalizeTab(requestedTab);
        }
        if (!agent.isManualEnabled()) {
            // 不替用户改开关（深链只打开页面）；提示启用后按向导配置
            scrollToView(cardManual);
            toast("直连模式未启用：打开开关后即可按向导配置");
            return;
        }
        // 只动界面：不重读/覆盖用户正在编辑但还没应用的字段
        updatingManual = true;
        switchManual.setChecked(true);
        updatingManual = false;
        panelManual.setVisibility(View.VISIBLE);
        applyEditorSelection(manualEditor);
        updateQuickPreview();
        updateWizard();
        scrollToView(manualWizard == null ? cardManual : manualWizard);
    }

    private void scrollToView(View target) {
        if (target == null || scrollMain == null) {
            return;
        }
        scrollMain.post(() -> {
            int[] targetLocation = new int[2];
            int[] scrollLocation = new int[2];
            target.getLocationInWindow(targetLocation);
            scrollMain.getLocationInWindow(scrollLocation);
            int y = scrollMain.getScrollY() + targetLocation[1] - scrollLocation[1] - dp(8);
            scrollMain.smoothScrollTo(0, Math.max(0, y));
        });
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density);
    }

    private void handleDeepLink(Intent intent) {
        if (intent == null) {
            return;
        }
        Uri data = intent.getData();
        if (data == null || !DeepLink.SCHEME.equalsIgnoreCase(data.getScheme())) {
            return;
        }
        String raw = data.toString();
        // v1.4.2：qiniao-bridge://config 只打开配置页（可反复点，不改任何配置）
        if (DeepLink.isConfigLink(raw)) {
            openConfigPage(DeepLink.parseConfigTab(raw));
            return;
        }
        // v1.4.0：qiniao-bridge://direct 一键配置直连模式（契约 v89 §3）
        if (DeepLink.isDirectLink(raw)) {
            handleDirectDeepLink(raw);
            return;
        }
        DeepLink.Params params = DeepLink.parse(raw);
        if (params.error != null) {
            toast(params.error);
            return;
        }
        if (!params.base.isEmpty()) {
            editBase.setText(params.base);
        }
        // §11.2：深链的 mode 只在首次配对时预选；已配对时以本地设置为准
        if (!agent.isPaired()) {
            applyModeFromDeepLink(params.mode);
        }
        editCode.setText(PairCode.group(params.code));
        doPair(params.code);
    }

    /** `qiniao-bridge://direct?...`：写入手填配置 → 保存 → 自动连接（契约 v89 §3）。 */
    private void handleDirectDeepLink(String raw) {
        DeepLink.DirectParams params = DeepLink.parseDirect(raw);
        if (params.error != null) {
            toast(params.error);
            return;
        }
        try {
            agent.applyManualFromDeepLink(params.toManualConfig());
        } catch (ManualConfig.InvalidConfig e) {
            toast(e.getMessage() == null ? "直连配置不正确" : e.getMessage());
            render();
            return;
        }
        editManualPlatformToken.setText("");
        editManualPeerToken.setText("");
        editQuickPeerToken.setText("");
        editQuickListenToken.setText("");
        manualDirty = false;
        ensureNotificationPermission();
        BridgeService.start(this);
        render();
        toast("已按深链启用直连模式");
    }

    private void applyModeFromDeepLink(String mode) {
        try {
            agent.setMode(mode);
        } catch (IllegalArgumentException e) {
            toast(e.getMessage() == null ? "方向不可用" : e.getMessage());
        }
        render();
    }

    private void toast(String message) {
        if (message == null || message.isEmpty()) {
            return;
        }
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }
}