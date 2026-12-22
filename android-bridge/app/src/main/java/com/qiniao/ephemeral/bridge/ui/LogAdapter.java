package com.qiniao.ephemeral.bridge.ui;

import android.graphics.Color;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import com.qiniao.ephemeral.bridge.R;
import com.qiniao.ephemeral.bridge.core.LogEntry;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/** 日志列表：等宽字体、最多 200 条、按级别着色。 */
public final class LogAdapter extends RecyclerView.Adapter<LogAdapter.Holder> {
    private static final int MAX_ITEMS = 200;
    private static final int COLOR_INFO = Color.parseColor("#9AA39A");
    private static final int COLOR_WARN = Color.parseColor("#E8B15E");
    private static final int COLOR_ERROR = Color.parseColor("#E8695E");

    private final List<LogEntry> items = new ArrayList<>();
    private final SimpleDateFormat timeFormat = new SimpleDateFormat("HH:mm:ss", Locale.getDefault());

    public void setAll(List<LogEntry> logs) {
        items.clear();
        if (logs != null) {
            int from = Math.max(0, logs.size() - MAX_ITEMS);
            items.addAll(logs.subList(from, logs.size()));
        }
        notifyDataSetChanged();
    }

    public void append(LogEntry entry) {
        if (entry == null) {
            return;
        }
        items.add(entry);
        if (items.size() > MAX_ITEMS) {
            items.remove(0);
            notifyDataSetChanged();
            return;
        }
        notifyItemInserted(items.size() - 1);
    }

    public int size() {
        return items.size();
    }

    @NonNull
    @Override
    public Holder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        View view = LayoutInflater.from(parent.getContext()).inflate(R.layout.item_log, parent, false);
        return new Holder(view);
    }

    @Override
    public void onBindViewHolder(@NonNull Holder holder, int position) {
        LogEntry entry = items.get(position);
        String prefix = timeFormat.format(new Date(entry.t));
        holder.text.setText(prefix + "  " + entry.msg);
        int color = COLOR_INFO;
        if ("warn".equals(entry.level)) {
            color = COLOR_WARN;
        } else if ("error".equals(entry.level)) {
            color = COLOR_ERROR;
        }
        holder.text.setTextColor(color);
    }

    @Override
    public int getItemCount() {
        return items.size();
    }

    static final class Holder extends RecyclerView.ViewHolder {
        final TextView text;

        Holder(@NonNull View itemView) {
            super(itemView);
            text = itemView.findViewById(R.id.textLog);
        }
    }
}