import Foundation
import SwiftUI

// MARK: - DTOs matching the local engine's GET /api/usage response

struct UsageSnapshot: Decodable {
    var generatedAt: String?
    var accounts: [AccountDTO]
    /// Codex (ChatGPT plan) usage, served apart from the Claude accounts (engine: src/codex.mjs).
    var codex: [AccountDTO]? = nil
    /// Gemini usage through the Antigravity CLI (engine: src/gemini.mjs); same shape, same panel.
    var gemini: [AccountDTO]? = nil
    /// Every account, Codex included, folded into one capacity-weighted picture (engine: src/fleet.mjs).
    var fleet: FleetDTO?
}

// MARK: - Fleet (GET /api/usage .fleet)

struct FleetDTO: Decodable {
    struct Accounts: Decodable {
        var total: Int
        var counted: Int
        var unknown: Int
        var blocked: Int
        var weightsAssumed: Int?
    }
    struct Event: Decodable {
        var at: String
        var inMs: Double
        var kind: String
        var account: String
        var restoresPct: Double
    }
    struct Pace: Decodable {
        struct Exhausting: Decodable { var account: String }
        var ratio: Double?
        var accounts: Int
        var exhausting: [Exhausting]
    }
    var accounts: Accounts
    var usedPct: Double?
    var freePct: Double?
    var backSoonPct: Double?
    var lockedPct: Double?
    var severity: String?
    var soonMs: Double?
    var events: [Event]
    var nextEvent: Event?
    var nextWeekly: Event?
    var freshBy: String?
    var pace: Pace
    /// Banked limit resets across the fleet (absent from engines before banked-reset support).
    var bankedResets: BankedFleet?

    struct BankedFleet: Decodable {
        struct Holder: Decodable {
            var account: String; var left: Int; var nextExpiresAt: String?
            var weeklyLeft: Int?; var modelLeft: Int?; var modelName: String?
        }
        var left: Int
        var weeklyLeft: Int?
        var modelLeft: Int?
        var modelName: String?
        var accounts: [Holder]

        func countText(long: Bool) -> String {
            BankedResetsDTO.countText(left: left, weekly: weeklyLeft, model: modelLeft, modelName: modelName, long: long)
        }
        var helpText: String {
            accounts.map { h in
                "\(h.account): " + BankedResetsDTO.countText(left: h.left, weekly: h.weeklyLeft, model: h.modelLeft, modelName: h.modelName, long: true)
                    + (h.nextExpiresAt.flatMap(BankedResetsDTO.day).map { ", use by \($0)" } ?? "")
            }.joined(separator: "\n")
        }
    }

    var tone: Severity {
        switch severity { case "critical": return .alarm; case "warning": return .warn; default: return .normal }
    }
    var fillColor: Color {
        switch tone { case .alarm: return Theme.alarm; case .warn: return Theme.warn; default: return Theme.calm }
    }
    var soonHours: Int { Int(((soonMs ?? 18_000_000) / 3_600_000).rounded()) }
    /// Where usage would sit if the fleet were exactly on pace (the tick on the bar).
    var onPacePct: Double? {
        guard let r = pace.ratio, r > 0, let u = usedPct else { return nil }
        return min(100, max(0, u / r))
    }
}

struct AccountDTO: Decodable, Identifiable {
    var id: String
    var label: String?
    var tier: String?
    var usage: UsageDTO?
    var error: String?
    var message: String?
    var stale: Bool?
    var status: Int?
    var email: String? = nil
    /// "codex" or "gemini" for those entries; nil for Claude accounts.
    var provider: String? = nil

    var name: String { label ?? id }
    /// The row holds another account's login ("login belongs to x@y"); the engine withholds its usage.
    var isWrongLogin: Bool { error?.hasPrefix("login belongs to ") == true }
    var isRelogin: Bool { error == "needs_relogin" || isWrongLogin }
    var isErrored: Bool { error != nil && !isRelogin }
    var worstPct: Double {
        guard let u = usage else { return 0 }
        return max(u.session?.pct ?? 0, u.weekly?.pct ?? 0)
    }
    // Tiered: at-limit > needs-relogin > warning > usage > idle  (matches the web app).
    // The app and web boards sort ascending (most available on top); the widget
    // sorts descending because it only has room for the most-constrained few.
    var sortKey: Double {
        let w = worstPct
        var tier = 0.0
        if usage != nil && w >= Theme.critPct { tier = 3 }
        else if isRelogin { tier = 2 }
        else if usage != nil && w >= Theme.warnPct { tier = 1 }
        return tier * 1000 + w
    }
}

struct UsageDTO: Decodable {
    var session: WindowDTO?
    /// false when the plan has no 5-hour session limit (verified Ultra, 2026-10-30);
    /// nil from engines older than v1.11.0 and when nothing is known.
    var sessionLimit: Bool? = nil
    var weekly: WindowDTO?
    // Per-model weekly sub-limits, in the order the API reports them. The set of
    // models is not fixed (was Opus/Sonnet, now Fable), so we render whatever
    // the engine surfaces rather than hardcoding names.
    var weeklyModels: [ModelLimitDTO]?
    var overage: OverageDTO?
    /// Banked limit resets (one-off grants that refill limits when used from Claude Code).
    var bankedResets: BankedResetsDTO? = nil
    /// Codex only: the credits balance, and why usage is blocked when it is.
    var credits: CreditsDTO? = nil
    var limitReached: String? = nil
}

struct CreditsDTO: Decodable {
    var balance: Double?
    var unlimited: Bool?
}

struct BankedResetsDTO: Decodable {
    struct Grant: Decodable {
        var id: String
        var label: String?
        var left: Int
        var total: Int?
        var endsAt: String?
        var usableNow: Bool?
        var useRequiresLimit: Bool?
        var paused: Bool?
        /// "weekly" clears the week; "model" clears only a per-model weekly limit (Fable). Engine v1.12.0+.
        var kind: String?
        var givesBackWeekly: Bool?
    }
    var left: Int
    /// Week resets and model-only (Fable) resets; nil from engines before v1.12.0.
    var weeklyLeft: Int?
    var modelLeft: Int?
    var modelName: String?
    var total: Int?
    var usableNow: Bool?
    var nextExpiresAt: String?
    var grants: [Grant]?

    /// Tooltip: one line per live grant, matching the web board's wording.
    var helpText: String {
        var lines = (grants ?? []).filter { $0.left > 0 }.map { g -> String in
            let by = g.endsAt.flatMap(BankedResetsDTO.day).map { ", use by \($0)" } ?? ""
            let when = g.paused == true ? "paused" : g.usableNow == true ? "usable now"
                : g.useRequiresLimit != false ? "usable at a limit" : "not usable yet"
            let what = g.kind == "model" ? (g.givesBackWeekly == true ? " [model limit only; gives back its share of the week]" : " [model limit only]") : ""
            return "\(g.label ?? "Reset"): \(g.left) of \(g.total ?? g.left) left\(by) (\(when))\(what)"
        }
        if lines.isEmpty, let d = nextExpiresAt.flatMap(BankedResetsDTO.day) { lines.append("use by \(d)") }
        lines.append("Refills your limits when used from Claude Code.")
        return lines.joined(separator: "\n")
    }

    /// "2 resets · 3 Fable" (long) or "2 F3" (short): week resets first, then
    /// model-only resets. Mirrors resetCounts in the web page.
    static func countText(left: Int, weekly: Int?, model: Int?, modelName: String?, long: Bool) -> String {
        let wk = weekly ?? left, md = model ?? 0, name = modelName ?? "model"
        var parts: [String] = []
        if wk > 0 { parts.append(long ? "\(wk) reset\(wk == 1 ? "" : "s")" : "\(wk)") }
        if md > 0 { parts.append(long ? "\(md) \(name)" : "\(name.prefix(1))\(md)") }
        return parts.joined(separator: long ? " · " : " ")
    }
    func countText(long: Bool) -> String {
        BankedResetsDTO.countText(left: left, weekly: weeklyLeft, model: modelLeft, modelName: modelName, long: long)
    }

    static func day(_ iso: String) -> String? {
        TimeFmt.parse(iso)?.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }
}

struct WindowDTO: Decodable {
    var pct: Double?
    var resetsAt: String?
    var severity: String?
    var active: Bool?
}

struct ModelLimitDTO: Decodable {
    var name: String
    var pct: Double?
    var resetsAt: String?
    var severity: String?
    var active: Bool?
    /// The model's slice of the week: used so far and the most it may use, as % of the week.
    var weeklySharePct: Double? = nil
    var weeklyAllowancePct: Double? = nil

    var shareHelp: String? {
        guard let used = weeklySharePct, let cap = weeklyAllowancePct else { return nil }
        return "\(name) has used \(Int(used))% of the week; it may use up to \(Int(cap))%. Its usage counts in the weekly limit too."
    }
}

struct OverageDTO: Decodable {
    var usedUsd: Double
    var limitUsd: Double
    var pct: Double?
    var currency: String?
    var enabled: Bool?
}

// MARK: - Severity

enum Severity {
    case idle, normal, warn, alarm
    static func of(_ pct: Double?) -> Severity {
        guard let p = pct else { return .idle }
        if p >= Theme.critPct { return .alarm }
        if p >= Theme.warnPct { return .warn }
        if p <= 0 { return .idle }
        return .normal
    }
    var color: Color {
        switch self {
        case .alarm: return Theme.alarm
        case .warn:  return Theme.warn
        case .idle:  return Theme.ink4
        case .normal: return Theme.ink
        }
    }
    var meterColor: Color {
        switch self {
        case .alarm: return Theme.alarm
        case .warn:  return Theme.warn
        case .idle:  return Theme.calmDim
        case .normal: return Theme.calm
        }
    }
}

// MARK: - Time helpers

enum TimeFmt {
    static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parse(_ s: String?) -> Date? {
        guard let s = s else { return nil }
        return iso.date(from: s) ?? isoPlain.date(from: s)
    }

    /// "1d 4h" / "3h 12m" / "8m" — short duration until `date`.
    static func short(_ date: Date?, now: Date = Date()) -> String {
        guard let date = date else { return "" }
        let secs = Int(date.timeIntervalSince(now))
        if secs <= 0 { return "now" }
        let d = secs / 86400, h = (secs % 86400) / 3600, m = (secs % 3600) / 60
        if d > 0 { return "\(d)d \(h)h" }
        if h > 0 { return "\(h)h \(m)m" }
        return "\(m)m"
    }

    /// "in 3h 12m" / "now" — countdown to an event.
    static func inText(_ iso: String?, now: Date = Date()) -> String {
        let t = short(parse(iso), now: now)
        if t == "now" { return "now" }
        return t.isEmpty ? "" : "in \(t)"
    }

    /// "Wed, Sep 16 5:00 AM" for a far-off moment.
    static func dayClock(_ iso: String?) -> String {
        guard let d = parse(iso) else { return "" }
        let f = DateFormatter()
        f.dateFormat = "EEE, MMM d h:mm a"
        return f.string(from: d)
    }

    /// "Sat, Oct 24" for a reset date.
    static func day(_ iso: String?) -> String {
        guard let d = parse(iso) else { return "" }
        return d.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }

    /// The label under a window at 0%. An unused week still has a fixed reset
    /// date upstream, so it shows that; an unused session has none ("idle").
    static func restingText(session: Bool, resetsAt: String?) -> String {
        if session { return "idle" }
        let d = day(resetsAt)
        return d.isEmpty ? "at rest" : "resets \(d)"
    }

    static func resetText(_ iso: String?, now: Date = Date()) -> String {
        let t = short(parse(iso), now: now)
        if t == "now" { return "resetting…" }
        return t.isEmpty ? "" : "resets in \(t)"
    }
}

func usd(_ n: Double, fraction: Bool = true) -> String {
    let f = NumberFormatter()
    f.numberStyle = .currency
    f.currencyCode = "USD"
    f.maximumFractionDigits = fraction ? 2 : 0
    f.minimumFractionDigits = fraction ? 2 : 0
    return f.string(from: NSNumber(value: n)) ?? "$\(n)"
}
