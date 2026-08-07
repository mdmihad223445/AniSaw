import { useEffect, useState } from "react";
import type { Anime, User, UserRole } from "../types";
import { gravatar } from "../storage";
import {
  RoleBadge, AnimeCard, EmptyContent, Gate,
  profileIcons, profileTabLabel,
  formatIst, breakdownDuration,
  type Page,
} from "../shared";

export function Profile({ user, viewer, animes, tab, setTab, go, logout, setMessage }: { user: User | null; viewer: User | null; animes: Anime[]; tab: "watching" | "toWatch" | "watched"; setTab: (t: "watching" | "toWatch" | "watched") => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void }) {
  // Live "now" tick — only used when this profile is a premium user, so the
  // countdown updates every second.
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    if (user?.role !== "premium user" || !user?.premiumExpiresAt) return;
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [user?.role, user?.premiumExpiresAt]);

  if (!user) return <Gate />;
  const ids = user[tab];
  const ownProfile = viewer?.id === user.id;
  const savedAnime = ids.map((id) => animes.find((a) => a.id === id)).filter(Boolean) as Anime[];

  // Premium countdown — only show on the user's own profile (other viewers
  // don't need to see the countdown, just the role badge).
  const isPremium = user.role === "premium user" && user.premiumExpiresAt;
  const remainingMs = isPremium ? (new Date(user.premiumExpiresAt!).getTime() - nowTick) : 0;
  const cd = breakdownDuration(remainingMs);
  const expired = isPremium && remainingMs <= 0;

  return (
    <div className="profile-page">
      {/* Banner */}
      <div className={`profile-banner profile-banner-${user.bannerSize || "wide"} ${user.bannerUrl ? "" : "empty"}`}>
        {user.bannerUrl ? <img src={user.bannerUrl} alt="" /> : <span>No profile banner</span>}
      </div>

      {/* Overlapping Avatar + Info Section */}
      <div className="profile-info-section">
        <div className="profile-info-left">
          <img className="profile-avatar" src={user.avatarUrl || gravatar(user.email)} alt={user.username} />
          <div className="profile-user-details">
            <h1 className="profile-username">{user.fullName || user.username}</h1>
            <div className="profile-meta-row">
              <span className="profile-at-username">@{user.username}</span>
              <RoleBadge role={(user.role || "free user") as UserRole} verified={false} />
              {ownProfile && isPremium && (
                <span className={`premium-countdown${expired ? " expired" : ""}`} title={`Premium ends ${formatIst(user.premiumExpiresAt)}`}>
                  {expired
                    ? "Premium expired — reverting"
                    : `⏳ ${String(cd.days).padStart(2, "0")}d ${String(cd.hours).padStart(2, "0")}h ${String(cd.minutes).padStart(2, "0")}m ${String(cd.seconds).padStart(2, "0")}s`}
                </span>
              )}
            </div>
            {ownProfile && isPremium && (
              <div className="premium-meta-row">
                <span><strong>Given at:</strong> {formatIst(user.premiumGrantedAt) || "—"}</span>
                <span><strong>End at:</strong> {formatIst(user.premiumExpiresAt) || "—"}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="profile-tabs-bar">
        {(["watching", "toWatch", "watched"] as const).map((t) => (
          <button key={t} className={`profile-tab-btn${tab === t ? " active" : ""}`} onClick={() => setTab(t)}>
            <img src={profileIcons[t]} alt="" className="profile-tab-icon" />
            <span>{profileTabLabel[t]}</span>
            <span className="profile-tab-count">{user[t].length}</span>
          </button>
        ))}
      </div>

      {/* Grid */}
      <div className="profile-grid-wrap">
        {savedAnime.length ? (
          <div className="anime-grid">{savedAnime.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
        ) : (
          <EmptyContent title="Empty library" text="Saved anime will show here." centered />
        )}
        {ownProfile && (
          <div className="profile-bottom-actions">
            <button className="danger" onClick={logout}>Log Out</button>
          </div>
        )}
      </div>
    </div>
  );
}
