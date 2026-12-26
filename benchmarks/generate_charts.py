#!/usr/bin/env python3
"""Generate thesis evaluation charts directly from verified benchmark CSV logs.

Outputs:
  - 08_chart_convergence_latency.png
  - 09_chart_tombstone_memory_drop.png

Usage:
  python3 benchmarks/generate_charts.py
  python3 benchmarks/generate_charts.py --csv <path> --out-dir <dir>
"""

from __future__ import annotations

import argparse
import csv
import statistics
from collections import defaultdict
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
from matplotlib.lines import Line2D
from matplotlib.patches import Patch

DEFAULT_CSV = (
    Path("benchmarks/logs")
    / "benchmark-metrics-bench-docker-2026-12-25T15-02-17-103Z-88b34cd.csv"
)
DEFAULT_OUT_DIR = Path("thesis-overleaf/assets/screenshots")

# Palette matched to thesis-overleaf/main.tex
COLORS = {
    "delta-orset-gc": "#1F5A8A",     # barGc
    "delta-orset-no-gc": "#B03A2E",  # barNoGc
    "cvrdt-orset-full": "#C67D1A",   # barFull
    "client-server-lww": "#5E6C7A",  # barLww
    "slate": "#44546A",              # skikdaSlate
}

ENGINES = [
    "delta-orset-gc",
    "delta-orset-no-gc",
    "cvrdt-orset-full",
    "client-server-lww",
]

CELL_ORDER = [
    ("schedule-a", "W1-balanced-churn", "A-W1"),
    ("schedule-a", "W2-deletion-heavy", "A-W2"),
    ("schedule-b", "W1-balanced-churn", "B-W1"),
    ("schedule-b", "W2-deletion-heavy", "B-W2"),
    ("schedule-c", "W1-balanced-churn", "C-W1"),
    ("schedule-c", "W2-deletion-heavy", "C-W2"),
]


def configure_style() -> None:
    plt.rcParams.update(
        {
            "font.family": "serif",
            "font.serif": ["DejaVu Serif", "Times New Roman", "serif"],
            "mathtext.fontset": "dejavuserif",
            "font.size": 9.5,
            "axes.titlesize": 10.2,
            "axes.titleweight": "bold",
            "axes.labelsize": 9.6,
            "axes.edgecolor": COLORS["slate"],
            "axes.linewidth": 0.8,
            "xtick.color": "#1E242B",
            "ytick.color": "#1E242B",
            "xtick.direction": "out",
            "ytick.direction": "out",
            "legend.frameon": True,
            "legend.facecolor": "white",
            "legend.edgecolor": "#CBD2D9",
            "legend.framealpha": 0.96,
            "figure.facecolor": "white",
            "axes.facecolor": "white",
        }
    )


def load_rows(csv_path: Path) -> list[dict[str, str]]:
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    if not rows:
        raise SystemExit(f"No rows found in CSV: {csv_path}")
    return rows


def ols_fit(xs: list[float], ys: list[float]) -> tuple[float, float]:
    """Compute ordinary least-squares slope and intercept using pure Python."""
    x_mean = statistics.fmean(xs)
    y_mean = statistics.fmean(ys)
    denom = sum((x - x_mean) ** 2 for x in xs)
    if denom == 0.0:
        return 0.0, y_mean
    slope = sum((x - x_mean) * (y - y_mean) for x, y in zip(xs, ys)) / denom
    intercept = y_mean - slope * x_mean
    return slope, intercept


def style_axes(ax: plt.Axes) -> None:
    ax.yaxis.grid(True, linestyle="--", linewidth=0.65, color="#9AA5B1", alpha=0.4)
    ax.set_axisbelow(True)
    ax.spines["top"].set_color("#CBD2D9")
    ax.spines["right"].set_color("#CBD2D9")
    ax.spines["left"].set_color(COLORS["slate"])
    ax.spines["bottom"].set_color(COLORS["slate"])


def generate_convergence_latency_chart(
    rows: list[dict[str, str]],
    out_path: Path,
) -> None:
    grouped: dict[tuple[str, str, str], list[float]] = defaultdict(list)
    commits = sorted({r["git_commit"] for r in rows})
    commit_label = commits[0] if commits else "unknown"

    for row in rows:
        key = (row["schedule"], row["workload"], row["engine"])
        grouped[key].append(float(row["convergence_latency_ms"]))

    n_trials = min(
        len(grouped[(sched, wl, eng)])
        for sched, wl, _ in CELL_ORDER
        for eng in ENGINES
    )

    fig, ax = plt.subplots(figsize=(9.4, 4.7))
    style_axes(ax)

    x_centers = list(range(len(CELL_ORDER)))
    bar_width = 0.19
    offsets = [-1.5 * bar_width, -0.5 * bar_width, 0.5 * bar_width, 1.5 * bar_width]

    for eng, offset in zip(ENGINES, offsets):
        means: list[float] = []
        lower_err: list[float] = []
        upper_err: list[float] = []

        for sched, wl, _ in CELL_ORDER:
            vals = grouped[(sched, wl, eng)]
            mean_val = statistics.fmean(vals)
            means.append(mean_val)
            lower_err.append(mean_val - min(vals))
            upper_err.append(max(vals) - mean_val)

        positions = [x + offset for x in x_centers]
        ax.bar(
            positions,
            means,
            width=bar_width * 0.94,
            color=COLORS[eng],
            edgecolor="#243B53",
            linewidth=0.45,
            label=eng,
            zorder=3,
        )
        ax.errorbar(
            positions,
            means,
            yerr=[lower_err, upper_err],
            fmt="none",
            ecolor="#222222",
            elinewidth=0.9,
            capsize=2.2,
            capthick=0.8,
            zorder=4,
        )

        for pos, mean_val, up in zip(positions, means, upper_err):
            ax.text(
                pos,
                mean_val + up + 8.0,
                f"{round(mean_val):d}",
                ha="center",
                va="bottom",
                rotation=90,
                fontsize=7.3,
                color="#1E242B",
            )

    ax.set_xticks(x_centers)
    ax.set_xticklabels([label for _, _, label in CELL_ORDER], fontsize=9.2)
    ax.set_ylabel(r"Mean Convergence Latency $T_{\mathrm{conv}}$ (ms)")
    ax.set_xlabel(
        rf"Fault Schedule and Workload Cell ($n = {n_trials}$ paired trials/cell, commit {commit_label})"
    )
    ax.set_ylim(0, 470)
    ax.set_xlim(-0.55, len(CELL_ORDER) - 0.45)
    ax.yaxis.set_major_locator(mticker.MultipleLocator(100))

    leg = ax.legend(
        loc="lower center",
        bbox_to_anchor=(0.5, 1.02),
        ncol=4,
        columnspacing=1.3,
        handlelength=1.4,
        fontsize=8.6,
        prop={"family": "DejaVu Sans Mono", "size": 8.0},
    )
    leg.get_frame().set_linewidth(0.7)

    fig.tight_layout(rect=(0.0, 0.0, 1.0, 0.96))
    fig.savefig(out_path, dpi=300, bbox_inches="tight", pad_inches=0.08)
    plt.close(fig)


def generate_tombstone_memory_chart(
    rows: list[dict[str, str]],
    out_path: Path,
) -> None:
    fig, (ax_a, ax_b) = plt.subplots(
        1,
        2,
        figsize=(10.8, 4.6),
        sharey=True,
        gridspec_kw={"width_ratios": [1.05, 1.0], "wspace": 0.08},
    )
    style_axes(ax_a)
    style_axes(ax_b)

    # --- Panel (a): Tombstone Growth vs. Cumulative Deletions (all 48 trials) ---
    no_gc_rows = [r for r in rows if r["engine"] == "delta-orset-no-gc"]
    full_rows = [r for r in rows if r["engine"] == "cvrdt-orset-full"]
    gc_rows = [r for r in rows if r["engine"] == "delta-orset-gc"]
    lww_rows = [r for r in rows if r["engine"] == "client-server-lww"]

    # Confirm no-gc and cvrdt-orset-full have identical tombstone byte footprints
    no_gc_pairs = sorted(
        (float(r["deletions_total"]), float(r["mean_tombstone_bytes"]))
        for r in no_gc_rows
    )
    full_pairs = sorted(
        (float(r["deletions_total"]), float(r["mean_tombstone_bytes"]))
        for r in full_rows
    )
    if no_gc_pairs != full_pairs:
        raise SystemExit(
            "Expected identical tombstone series for delta-orset-no-gc and cvrdt-orset-full"
        )

    xs_nogc = [p[0] for p in no_gc_pairs]
    ys_nogc = [p[1] for p in no_gc_pairs]
    xs_lww = [float(r["deletions_total"]) for r in lww_rows]
    ys_lww = [float(r["mean_tombstone_bytes"]) for r in lww_rows]
    xs_gc = [float(r["deletions_total"]) for r in gc_rows]
    ys_gc = [float(r["mean_tombstone_bytes"]) for r in gc_rows]
    frontier_mean = statistics.fmean(
        float(r["mean_collected_frontier_bytes"]) for r in gc_rows
    )

    x_min = min(xs_nogc + xs_lww + xs_gc) - 2.0
    x_max = max(xs_nogc + xs_lww + xs_gc) + 2.5
    fit_x = [x_min, x_max]

    slope_ng, intercept_ng = ols_fit(xs_nogc, ys_nogc)
    ax_a.plot(
        fit_x,
        [slope_ng * x + intercept_ng for x in fit_x],
        linestyle="--",
        linewidth=1.35,
        color=COLORS["delta-orset-no-gc"],
        zorder=2,
    )
    ax_a.scatter(
        xs_nogc,
        ys_nogc,
        marker="s",
        s=34,
        color=COLORS["delta-orset-no-gc"],
        edgecolor="#243B53",
        linewidth=0.4,
        zorder=4,
    )

    slope_lww, intercept_lww = ols_fit(xs_lww, ys_lww)
    ax_a.plot(
        fit_x,
        [slope_lww * x + intercept_lww for x in fit_x],
        linestyle=":",
        linewidth=1.35,
        color=COLORS["client-server-lww"],
        zorder=2,
    )
    ax_a.scatter(
        xs_lww,
        ys_lww,
        marker="D",
        s=28,
        color=COLORS["client-server-lww"],
        edgecolor="#243B53",
        linewidth=0.4,
        zorder=4,
    )

    ax_a.axhline(
        frontier_mean,
        linestyle="-.",
        linewidth=1.15,
        color=COLORS["slate"],
        zorder=2,
    )
    ax_a.plot(
        fit_x,
        [2.0, 2.0],
        linestyle="-",
        linewidth=1.4,
        color=COLORS["delta-orset-gc"],
        zorder=3,
    )
    ax_a.scatter(
        xs_gc,
        ys_gc,
        marker="o",
        s=28,
        color=COLORS["delta-orset-gc"],
        edgecolor="#102A43",
        linewidth=0.35,
        zorder=5,
    )

    # Non-overlapping annotations derived from data
    peak_del, peak_bytes = max(no_gc_pairs, key=lambda p: p[1])
    ax_a.annotate(
        f"Peak: {round(peak_bytes):,} B\n({int(peak_del)} deletions)",
        xy=(peak_del, peak_bytes),
        xytext=(31.5, 6500),
        fontsize=7.3,
        color=COLORS["delta-orset-no-gc"],
        bbox=dict(
            boxstyle="round,pad=0.28",
            facecolor="white",
            edgecolor=COLORS["delta-orset-no-gc"],
            linewidth=0.6,
            alpha=0.96,
        ),
        arrowprops=dict(
            arrowstyle="->",
            color=COLORS["delta-orset-no-gc"],
            lw=0.85,
            connectionstyle="arc3,rad=-0.08",
        ),
        zorder=6,
    )

    ax_a.text(
        47.5,
        1180,
        rf"Post-GC floor: 2 B (0 tombstones)"
        "\n"
        rf"Constant $|F_i| = {frontier_mean:.0f}$ B",
        fontsize=7.2,
        color=COLORS["slate"],
        ha="center",
        va="bottom",
        bbox=dict(
            boxstyle="round,pad=0.28",
            facecolor="white",
            edgecolor=COLORS["slate"],
            linewidth=0.55,
            alpha=0.96,
        ),
        zorder=6,
    )
    ax_a.annotate(
        "",
        xy=(48.0, frontier_mean + 20),
        xytext=(48.0, 1140),
        arrowprops=dict(arrowstyle="->", color=COLORS["slate"], lw=0.75),
        zorder=5,
    )

    ax_a.set_title("(a) Tombstone Growth vs. Deletions (48 Trials)", pad=8)
    ax_a.set_xlabel("Cumulative Deletions per Trial")
    ax_a.set_ylabel(r"Mean Tombstone Map Size $|R_i|$ (Bytes)")
    ax_a.set_xlim(x_min, x_max)
    ax_a.set_ylim(0, 8550)
    ax_a.yaxis.set_major_formatter(mticker.StrMethodFormatter("{x:,.0f}"))
    ax_a.yaxis.set_major_locator(mticker.MultipleLocator(1000))

    # --- Panel (b): Post-GC Tombstone Drop Across Conditions (6 CSV cells) ---
    grouped_tomb: dict[tuple[str, str, str], list[float]] = defaultdict(list)
    for row in rows:
        grouped_tomb[(row["schedule"], row["workload"], row["engine"])].append(
            float(row["mean_tombstone_bytes"])
        )

    bar_engines = [
        "delta-orset-no-gc",
        "client-server-lww",
        "delta-orset-gc",
    ]
    bar_width = 0.25
    bar_offsets = [-bar_width, 0.0, bar_width]
    x_cells = list(range(len(CELL_ORDER)))

    drop_pcts: list[float] = []
    for sched, wl, label in CELL_ORDER:
        ng_mean = statistics.fmean(grouped_tomb[(sched, wl, "delta-orset-no-gc")])
        gc_mean = statistics.fmean(grouped_tomb[(sched, wl, "delta-orset-gc")])
        drop_pcts.append((1.0 - gc_mean / ng_mean) * 100.0)

    for eng, offset in zip(bar_engines, bar_offsets):
        means = [
            statistics.fmean(grouped_tomb[(sched, wl, eng)])
            for sched, wl, _ in CELL_ORDER
        ]
        positions = [x + offset for x in x_cells]
        ax_b.bar(
            positions,
            means,
            width=bar_width * 0.92,
            color=COLORS[eng],
            edgecolor="#243B53",
            linewidth=0.45,
            zorder=3,
        )
        if eng == "delta-orset-no-gc":
            for pos, val in zip(positions, means):
                ax_b.text(
                    pos,
                    val + 115,
                    f"{round(val):,}",
                    ha="center",
                    va="bottom",
                    fontsize=6.6,
                    color=COLORS["delta-orset-no-gc"],
                    fontweight="bold",
                )

    min_drop = min(drop_pcts)
    max_drop = max(drop_pcts)
    ax_b.text(
        0.50,
        0.96,
        f"Post-GC drop: −{min_drop:.2f}% to −{max_drop:.2f}% (2 B {{}}, 0 tombstones)",
        transform=ax_b.transAxes,
        ha="center",
        va="top",
        fontsize=7.2,
        color=COLORS["delta-orset-gc"],
        bbox=dict(
            boxstyle="round,pad=0.30",
            facecolor="white",
            edgecolor=COLORS["delta-orset-gc"],
            linewidth=0.65,
            alpha=0.96,
        ),
        zorder=6,
    )

    ax_b.set_title("(b) Post-GC Tombstone Drop by Cell (6 Cells)", pad=8)
    ax_b.set_xlabel("Fault Schedule and Workload Cell")
    ax_b.set_xticks(x_cells)
    ax_b.set_xticklabels([label for _, _, label in CELL_ORDER], fontsize=8.8)
    ax_b.set_xlim(-0.55, len(CELL_ORDER) - 0.45)
    ax_b.tick_params(axis="y", left=False)

    # Shared legend centered cleanly above both panels
    legend_handles = [
        Line2D(
            [0],
            [0],
            marker="s",
            color=COLORS["delta-orset-no-gc"],
            linestyle="--",
            linewidth=1.3,
            markersize=5.8,
            markeredgecolor="#243B53",
            markeredgewidth=0.4,
            label="delta-orset-no-gc / cvrdt-orset-full",
        ),
        Line2D(
            [0],
            [0],
            marker="D",
            color=COLORS["client-server-lww"],
            linestyle=":",
            linewidth=1.3,
            markersize=5.2,
            markeredgecolor="#243B53",
            markeredgewidth=0.4,
            label="client-server-lww",
        ),
        Line2D(
            [0],
            [0],
            marker="o",
            color=COLORS["delta-orset-gc"],
            linestyle="-",
            linewidth=1.4,
            markersize=5.5,
            markeredgecolor="#102A43",
            markeredgewidth=0.35,
            label="delta-orset-gc (2 B post-GC)",
        ),
        Line2D(
            [0],
            [0],
            color=COLORS["slate"],
            linestyle="-.",
            linewidth=1.2,
            label=rf"Collected frontier $|F_i| = {frontier_mean:.0f}$ B",
        ),
    ]
    leg = fig.legend(
        handles=legend_handles,
        loc="upper center",
        bbox_to_anchor=(0.51, 1.03),
        ncol=2,
        columnspacing=1.8,
        handlelength=2.2,
        prop={"family": "DejaVu Sans Mono", "size": 7.8},
    )
    leg.get_frame().set_linewidth(0.7)

    fig.subplots_adjust(left=0.08, right=0.98, bottom=0.13, top=0.80, wspace=0.08)
    fig.savefig(out_path, dpi=300, bbox_inches="tight", pad_inches=0.08)
    plt.close(fig)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, default=DEFAULT_CSV)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    args = parser.parse_args()

    configure_style()
    rows = load_rows(args.csv)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    latency_path = args.out_dir / "08_chart_convergence_latency.png"
    tombstone_path = args.out_dir / "09_chart_tombstone_memory_drop.png"

    generate_convergence_latency_chart(rows, latency_path)
    generate_tombstone_memory_chart(rows, tombstone_path)

    print(f"Loaded {len(rows)} rows from {args.csv}")
    print(f"Wrote {latency_path}")
    print(f"Wrote {tombstone_path}")


if __name__ == "__main__":
    main()
