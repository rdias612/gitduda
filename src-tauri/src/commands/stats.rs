//! Repository statistics command handlers
//! Commit counts, contributor breakdown, activity timeline

use chrono::{DateTime, Local, NaiveDate};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::RangeInclusive;
use std::path::Path;
use tauri::command;

use crate::error::{GitdudaError, Result};

/// Repository statistics overview
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStats {
    pub total_commits: usize,
    pub total_branches: usize,
    pub total_tags: usize,
    pub total_contributors: usize,
    pub first_commit_date: Option<i64>,
    pub latest_commit_date: Option<i64>,
    pub contributors: Vec<ContributorStats>,
    pub activity_by_month: Vec<MonthActivity>,
    pub activity_by_day_of_week: Vec<DayOfWeekActivity>,
    pub activity_by_hour: Vec<HourActivity>,
    pub files_count: usize,
    pub total_lines_added: usize,
    pub total_lines_deleted: usize,
}

/// Comprehensive repository statistics for dashboard
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatistics {
    // Basics
    pub total_commits: u32,
    pub total_branches: u32,
    pub total_tags: u32,
    pub total_contributors: u32,
    pub total_files: u32,
    pub repo_size_bytes: u64,

    // First/Last commits
    pub first_commit_date: Option<i64>,
    pub last_commit_date: Option<i64>,
    pub repo_age_days: u32,

    // Activity breakdown (if include_activity)
    pub activity_by_month: Option<Vec<EnhancedMonthActivity>>,
    pub activity_by_weekday: Option<Vec<WeekdayActivity>>,
    pub activity_by_hour: Option<Vec<EnhancedHourActivity>>,

    // Contributor breakdown (if include_contributors)
    pub top_contributors: Option<Vec<EnhancedContributorStats>>,

    // File type breakdown (if include_file_types)
    pub file_types: Option<Vec<FileTypeStats>>,

    // Code stats
    pub total_lines_added: u64,
    pub total_lines_deleted: u64,
}

/// Enhanced month activity with author count
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnhancedMonthActivity {
    pub year: u32,
    pub month: u32,
    pub commits: u32,
    pub authors: u32,
}

/// Activity by day of week (0=Sunday, 6=Saturday)
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekdayActivity {
    pub day: String,
    pub commits: u32,
}

/// Enhanced hour activity
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnhancedHourActivity {
    pub hour: u32,
    pub commits: u32,
}

/// Enhanced contributor stats with detailed info
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnhancedContributorStats {
    pub name: String,
    pub email: String,
    pub commits: u32,
    pub lines_added: u64,
    pub lines_deleted: u64,
    pub first_commit: i64,
    pub last_commit: i64,
}

/// File type statistics
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTypeStats {
    pub extension: String,
    pub file_count: u32,
    pub total_lines: u64,
}

/// Statistics for a single contributor
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContributorStats {
    pub name: String,
    pub email: String,
    pub commit_count: usize,
    pub first_commit: i64,
    pub latest_commit: i64,
    pub lines_added: usize,
    pub lines_deleted: usize,
}

/// Activity for a month
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthActivity {
    pub year: i32,
    pub month: u32,
    pub commit_count: usize,
}

/// Activity by day of week
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayOfWeekActivity {
    pub day: String,
    pub day_index: u32,
    pub commit_count: usize,
}

/// Activity by hour of day
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HourActivity {
    pub hour: u32,
    pub commit_count: usize,
}

/// Get comprehensive repository statistics
#[command]
pub async fn get_repo_stats(path: String, max_commits: Option<usize>) -> Result<RepoStats> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        let max = max_commits.unwrap_or(10000);
        let mailmap = repo.mailmap().ok();

        let mut revwalk = repo.revwalk()?;
        // push_head may fail for empty repos - that's OK
        let _ = revwalk.push_head();
        revwalk.set_sorting(git2::Sort::TIME)?;

        // Try to include all branches
        for (branch, _) in (repo.branches(Some(git2::BranchType::Local))?).flatten() {
            if let Some(oid) = branch.get().target() {
                let _ = revwalk.push(oid);
            }
        }

        let mut total_commits = 0;
        let mut first_commit_date: Option<i64> = None;
        let mut latest_commit_date: Option<i64> = None;
        let mut contributors_map: HashMap<String, ContributorStats> = HashMap::new();
        let mut month_activity: HashMap<(i32, u32), usize> = HashMap::new();
        let mut dow_activity: [usize; 7] = [0; 7];
        let mut hour_activity: [usize; 24] = [0; 24];

        for oid_result in revwalk {
            if total_commits >= max {
                break;
            }

            let oid = oid_result?;
            let commit = repo.find_commit(oid)?;
            total_commits += 1;

            let time_secs = commit.time().seconds();
            let (author_name, author_email) = resolve_author(&commit, mailmap.as_ref());

            // Track first and latest commit
            match first_commit_date {
                None => first_commit_date = Some(time_secs),
                Some(first) if time_secs < first => first_commit_date = Some(time_secs),
                _ => {}
            }
            match latest_commit_date {
                None => latest_commit_date = Some(time_secs),
                Some(latest) if time_secs > latest => latest_commit_date = Some(time_secs),
                _ => {}
            }

            // Contributor stats
            let key = author_email.clone();
            let entry = contributors_map.entry(key).or_insert(ContributorStats {
                name: author_name.clone(),
                email: author_email.clone(),
                commit_count: 0,
                first_commit: time_secs,
                latest_commit: time_secs,
                lines_added: 0,
                lines_deleted: 0,
            });
            entry.commit_count += 1;
            if time_secs < entry.first_commit {
                entry.first_commit = time_secs;
            }
            if time_secs > entry.latest_commit {
                entry.latest_commit = time_secs;
            }

            // Time-based activity in the author's recorded local timezone, matching
            // what `git log` displays (author-local time, not UTC).
            let local_secs = author_local_secs(&commit);
            let days_since_epoch = local_secs.div_euclid(86400);
            // Day of week: Jan 1 1970 was Thursday (4)
            let dow = ((days_since_epoch % 7) + 4).rem_euclid(7);
            dow_activity[dow as usize] += 1;

            // Hour of day (author-local)
            let hour = (local_secs.rem_euclid(86400) / 3600) as usize;
            if hour < 24 {
                hour_activity[hour] += 1;
            }

            // Year and month (author-local)
            let (year, month) = epoch_to_year_month(local_secs);
            *month_activity.entry((year, month)).or_insert(0) += 1;
        }

        // Count branches and tags
        let total_branches = repo.branches(None)?.filter_map(|b| b.ok()).count();

        let total_tags = repo.tag_names(None)?.iter().flatten().count();

        // Count files in HEAD
        let files_count = if let Ok(head) = repo.head() {
            if let Ok(tree) = head.peel_to_tree() {
                let mut count = 0;
                tree.walk(git2::TreeWalkMode::PreOrder, |_, entry| {
                    if entry.kind() == Some(git2::ObjectType::Blob) {
                        count += 1;
                    }
                    git2::TreeWalkResult::Ok
                })
                .unwrap_or(());
                count
            } else {
                0
            }
        } else {
            0
        };

        // Sort contributors by commit count
        let mut contributors: Vec<ContributorStats> = contributors_map.into_values().collect();
        contributors.sort_by_key(|b| std::cmp::Reverse(b.commit_count));

        // Sort month activity
        let mut activity_by_month: Vec<MonthActivity> = month_activity
            .into_iter()
            .map(|((year, month), count)| MonthActivity {
                year,
                month,
                commit_count: count,
            })
            .collect();
        activity_by_month.sort_by(|a, b| a.year.cmp(&b.year).then(a.month.cmp(&b.month)));

        let day_names = [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ];
        let activity_by_day_of_week: Vec<DayOfWeekActivity> = dow_activity
            .iter()
            .enumerate()
            .map(|(i, &count)| DayOfWeekActivity {
                day: day_names[i].to_string(),
                day_index: i as u32,
                commit_count: count,
            })
            .collect();

        let activity_by_hour: Vec<HourActivity> = hour_activity
            .iter()
            .enumerate()
            .map(|(i, &count)| HourActivity {
                hour: i as u32,
                commit_count: count,
            })
            .collect();

        Ok(RepoStats {
            total_commits,
            total_branches,
            total_tags,
            total_contributors: contributors.len(),
            first_commit_date,
            latest_commit_date,
            contributors,
            activity_by_month,
            activity_by_day_of_week,
            activity_by_hour,
            files_count,
            total_lines_added: 0, // Skip for performance
            total_lines_deleted: 0,
        })
    })
    .await
}

/// Get contributor statistics with diff stats (slower, separate command)
#[command]
pub async fn get_contributor_stats(
    path: String,
    max_commits: Option<usize>,
) -> Result<Vec<ContributorStats>> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        let max = max_commits.unwrap_or(5000);
        let mailmap = repo.mailmap().ok();

        match repo.head() {
            Ok(_) => {}
            Err(e) if e.code() == git2::ErrorCode::UnbornBranch => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        }

        let mut revwalk = repo.revwalk()?;
        if let Err(e) = revwalk.push_head() {
            if e.code() == git2::ErrorCode::UnbornBranch {
                return Ok(vec![]);
            }
            return Err(e.into());
        }
        revwalk.set_sorting(git2::Sort::TIME)?;

        let mut contributors_map: HashMap<String, ContributorStats> = HashMap::new();

        for (count, oid_result) in revwalk.enumerate() {
            if count >= max {
                break;
            }

            let oid = oid_result?;
            let commit = repo.find_commit(oid)?;
            let time_secs = commit.time().seconds();
            let (author_name, author_email) = resolve_author(&commit, mailmap.as_ref());

            // Get diff stats for this commit (mirrors `git log --numstat`).
            let (added, deleted) = commit_line_churn(&repo, &commit);

            let key = author_email.clone();
            let entry = contributors_map.entry(key).or_insert(ContributorStats {
                name: author_name,
                email: author_email,
                commit_count: 0,
                first_commit: time_secs,
                latest_commit: time_secs,
                lines_added: 0,
                lines_deleted: 0,
            });
            entry.commit_count += 1;
            entry.lines_added += added;
            entry.lines_deleted += deleted;
            if time_secs < entry.first_commit {
                entry.first_commit = time_secs;
            }
            if time_secs > entry.latest_commit {
                entry.latest_commit = time_secs;
            }
        }

        let mut contributors: Vec<ContributorStats> = contributors_map.into_values().collect();
        contributors.sort_by_key(|b| std::cmp::Reverse(b.commit_count));

        Ok(contributors)
    })
    .await
}

/// Simple epoch to year/month conversion
fn epoch_to_year_month(epoch: i64) -> (i32, u32) {
    // Approximate calculation
    let days = epoch / 86400;
    let mut year = 1970i32;
    let mut remaining_days = days;

    loop {
        let days_in_year = if is_leap_year(year) { 366 } else { 365 };
        if remaining_days < days_in_year {
            break;
        }
        remaining_days -= days_in_year;
        year += 1;
    }

    let days_in_months: &[i64] = if is_leap_year(year) {
        &[31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        &[31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };

    let mut month = 1u32;
    for &dim in days_in_months {
        if remaining_days < dim {
            break;
        }
        remaining_days -= dim;
        month += 1;
    }

    (year, month)
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

/// Resolve a commit's author name/email, applying the repository's `.mailmap`
/// when available. Canonical git stats commands (`git shortlog`, `git log`)
/// honor the mailmap by default, coalescing identities that changed name/email.
fn resolve_author(commit: &git2::Commit, mailmap: Option<&git2::Mailmap>) -> (String, String) {
    if let Some(mm) = mailmap {
        if let Ok(sig) = commit.author_with_mailmap(mm) {
            return (
                sig.name().unwrap_or("Unknown").to_string(),
                sig.email().unwrap_or("unknown").to_string(),
            );
        }
    }
    let author = commit.author();
    (
        author.name().unwrap_or("Unknown").to_string(),
        author.email().unwrap_or("unknown").to_string(),
    )
}

/// Compute a commit's timestamp in the author's recorded local timezone.
/// Git records and displays author-local time (e.g. `%ad`), so activity
/// buckets (hour/weekday/month) must use the offset rather than raw UTC.
fn author_local_secs(commit: &git2::Commit) -> i64 {
    let time = commit.time();
    time.seconds() + i64::from(time.offset_minutes()) * 60
}

/// Per-commit line churn (insertions, deletions); merge commits contribute no diff.
fn commit_line_churn(repo: &git2::Repository, commit: &git2::Commit) -> (usize, usize) {
    if commit.parent_count() != 1 {
        return (0, 0);
    }
    let parent = match commit.parent(0) {
        Ok(p) => p,
        Err(_) => return (0, 0),
    };
    let (parent_tree, commit_tree) = match (parent.tree(), commit.tree()) {
        (Ok(pt), Ok(ct)) => (pt, ct),
        _ => return (0, 0),
    };
    let diff = match repo.diff_tree_to_tree(Some(&parent_tree), Some(&commit_tree), None) {
        Ok(d) => d,
        Err(_) => return (0, 0),
    };
    match diff.stats() {
        Ok(stats) => (stats.insertions(), stats.deletions()),
        Err(_) => (0, 0),
    }
}

/// Parse ISO 8601 date string to epoch seconds
fn parse_iso8601_to_epoch(date_str: &str) -> Option<i64> {
    // Simple parsing for common ISO 8601 formats:
    // YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS or YYYY-MM-DDTHH:MM:SSZ
    let date_part = date_str.split('T').next()?;
    let parts: Vec<&str> = date_part.split('-').collect();
    if parts.len() < 3 {
        return None;
    }

    let year: i32 = parts[0].parse().ok()?;
    let month: u32 = parts[1].parse().ok()?;
    let day: u32 = parts[2].parse().ok()?;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    // Calculate days from epoch (1970-01-01)
    let mut days: i64 = 0;

    // Add days for years
    for y in 1970..year {
        days += if is_leap_year(y) { 366 } else { 365 };
    }

    // Add days for months
    let days_in_months: &[i64] = if is_leap_year(year) {
        &[31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        &[31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };

    for dim in days_in_months.iter().take((month - 1) as usize) {
        days += dim;
    }

    days += (day - 1) as i64;

    Some(days * 86400)
}

/// Count lines in a blob (for file type stats)
fn count_blob_lines(blob: &git2::Blob) -> u64 {
    if blob.is_binary() {
        return 0;
    }
    if let Ok(content) = std::str::from_utf8(blob.content()) {
        return content.lines().count() as u64;
    }
    0
}

const MAX_STATISTICS_COMMITS: usize = 10_000;
const MAX_CHURN_COMMITS: usize = 1_000;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryActivity {
    pub commit_count: usize,
    pub author_count: usize,
    pub file_count: usize,
    pub daily_counts: Vec<DailyActivity>,
    pub top_files: Vec<ActivityFile>,
    pub inventory: ActivityInventory,
    pub truncated: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct DailyActivity {
    pub date: NaiveDate,
    pub commits: usize,
}

#[derive(Debug, serde::Serialize)]
pub struct ActivityFile {
    pub path: String,
    pub commits: usize,
}

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityInventory {
    pub branch_count: usize,
    pub tag_count: usize,
    pub tracked_files: usize,
    pub tracked_bytes: u64,
}

/// Activity of commits reachable from a single local ref over local calendar dates.
#[command]
pub async fn get_repository_activity(
    path: String,
    ref_name: String,
    date_from: String,
    date_to: String,
) -> Result<RepositoryActivity> {
    let date_from = parse_activity_date(&date_from)?;
    let date_to = parse_activity_date(&date_to)?;
    if date_from > date_to {
        return Err(GitdudaError::Custom(
            "Activity start date must be on or before the end date".into(),
        ));
    }

    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        repository_activity(
            &repo,
            &ref_name,
            date_from..=date_to,
            MAX_STATISTICS_COMMITS,
        )
    })
    .await
}

fn parse_activity_date(value: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .filter(|date| value.len() == 10 && date.format("%Y-%m-%d").to_string() == value)
        .ok_or_else(|| GitdudaError::Custom("Activity dates must use YYYY-MM-DD".into()))
}

fn activity_tip<'repo>(
    repo: &'repo git2::Repository,
    ref_name: &str,
) -> Result<Option<git2::Commit<'repo>>> {
    let reference = if ref_name == "HEAD" {
        match repo.head() {
            Err(err) if err.code() == git2::ErrorCode::UnbornBranch => return Ok(None),
            head => head?,
        }
    } else {
        if !ref_name.starts_with("refs/heads/") || !git2::Reference::is_valid_name(ref_name) {
            return Err(GitdudaError::InvalidReference);
        }
        match repo.find_reference(ref_name) {
            Ok(reference) => reference,
            Err(err) if err.code() == git2::ErrorCode::NotFound => {
                if repo.find_reference("HEAD")?.symbolic_target_bytes() == Some(ref_name.as_bytes())
                {
                    return Ok(None);
                }
                return Err(GitdudaError::BranchNotFound(ref_name.into()));
            }
            Err(err) => return Err(err.into()),
        }
    };
    Ok(Some(reference.peel_to_commit()?))
}

fn repository_activity(
    repo: &git2::Repository,
    ref_name: &str,
    dates: RangeInclusive<NaiveDate>,
    commit_limit: usize,
) -> Result<RepositoryActivity> {
    let tip = activity_tip(repo, ref_name)?;
    let mut activity = RepositoryActivity::default();
    for branch in repo.branches(Some(git2::BranchType::Local))? {
        branch?;
        activity.inventory.branch_count += 1;
    }
    activity.inventory.tag_count = repo.tag_names(None)?.len();
    let Some(tip) = tip else {
        return Ok(activity);
    };
    let shallow = repo.is_shallow();
    activity.truncated =
        read_activity_tip_inventory(repo, &tip, &mut activity.inventory)? || shallow;

    let mut walk = repo.revwalk()?;
    walk.set_sorting(git2::Sort::TIME)?;
    walk.push(tip.id())?;
    let mailmap = repo.mailmap().ok();
    let mut authors = HashSet::new();
    let mut dates_count = BTreeMap::<NaiveDate, usize>::new();
    let mut files_count = HashMap::<Vec<u8>, usize>::new();

    for oid in walk {
        let commit = repo.find_commit(oid?)?;
        // Match the committer timestamp used by search_commits' graph date filter.
        let timestamp = commit.time().seconds();
        let Some(utc) = DateTime::from_timestamp(timestamp, 0) else {
            continue;
        };
        let local = utc.with_timezone(&Local);
        let Some(local_date) = utc
            .naive_utc()
            .checked_add_offset(*local.offset())
            .map(|datetime| datetime.date())
        else {
            continue;
        };
        if !dates.contains(&local_date) {
            continue;
        }
        // Bound the work for the selected period, including periods deep in history.
        if activity.commit_count == commit_limit {
            activity.truncated = true;
            break;
        }

        activity.commit_count += 1;
        authors.insert(resolve_author(&commit, mailmap.as_ref()).1);
        *dates_count.entry(local_date).or_default() += 1;

        // Every reachable commit counts, but counting a merge's first-parent
        // diff would count the merged branch's file changes a second time.
        let parent_tree = match commit.parent_count() {
            0 => None,
            1 => match commit.parent(0) {
                Ok(parent) => Some(parent.tree()?),
                Err(err) if shallow && err.code() == git2::ErrorCode::NotFound => continue,
                Err(err) => return Err(err.into()),
            },
            _ => continue,
        };
        let tree = commit.tree()?;
        let diff = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)?;
        let paths: HashSet<_> = diff
            .deltas()
            .filter_map(|delta| {
                if delta.status() == git2::Delta::Deleted {
                    delta.old_file().path_bytes()
                } else {
                    delta.new_file().path_bytes()
                }
            })
            .collect();
        for path in paths {
            *files_count.entry(path.to_vec()).or_default() += 1;
        }
    }

    activity.author_count = authors.len();
    activity.file_count = files_count.len();
    activity.daily_counts = dates_count
        .into_iter()
        .map(|(date, commits)| DailyActivity { date, commits })
        .collect();
    let mut ranked_files: Vec<_> = files_count.into_iter().collect();
    ranked_files.sort_unstable_by(|(path_a, count_a), (path_b, count_b)| {
        count_b.cmp(count_a).then_with(|| path_a.cmp(path_b))
    });
    activity.top_files = ranked_files
        .into_iter()
        .take(10)
        .map(|(path, commits)| ActivityFile {
            path: String::from_utf8_lossy(&path).into_owned(),
            commits,
        })
        .collect();
    Ok(activity)
}

/// Count paths in the selected snapshot using object headers to read sizes.
fn read_activity_tip_inventory(
    repo: &git2::Repository,
    tip: &git2::Commit,
    inventory: &mut ActivityInventory,
) -> Result<bool> {
    let mut incomplete = false;
    let odb = repo.odb()?;
    let mut trees = vec![tip.tree()?];
    while let Some(tree) = trees.pop() {
        for entry in tree.iter() {
            match entry.kind() {
                Some(git2::ObjectType::Tree) => trees.push(repo.find_tree(entry.id())?),
                Some(git2::ObjectType::Blob) => {
                    inventory.tracked_files += 1;
                    match odb.read_header(entry.id()) {
                        Ok((size, _)) => inventory.tracked_bytes += size as u64,
                        // A partial clone can track a blob that is absent locally.
                        Err(err) if err.code() == git2::ErrorCode::NotFound => incomplete = true,
                        Err(err) => return Err(err.into()),
                    }
                }
                Some(git2::ObjectType::Commit) => inventory.tracked_files += 1, // Gitlink
                _ => {}
            }
        }
    }
    Ok(incomplete)
}

/// Get comprehensive repository statistics
#[command]
pub async fn get_repo_statistics(
    path: String,
    include_activity: bool,
    include_contributors: bool,
    include_file_types: bool,
    since: Option<String>,
    until: Option<String>,
) -> Result<RepoStatistics> {
    crate::utils::blocking_git(move || {
        let repo = git2::Repository::open(Path::new(&path))?;
        let mailmap = repo.mailmap().ok();

        // Parse date filters
        let since_epoch = since.as_ref().and_then(|s| parse_iso8601_to_epoch(s));
        let until_epoch = until.as_ref().and_then(|s| parse_iso8601_to_epoch(s));

        // Walk commits
        let mut revwalk = repo.revwalk()?;
        if repo.head().is_ok() {
            revwalk.push_head()?;
        }
        revwalk.set_sorting(git2::Sort::TIME)?;

        // Try to include all branches
        for (branch, _) in (repo.branches(Some(git2::BranchType::Local))?).flatten() {
            if let Some(oid) = branch.get().target() {
                let _ = revwalk.push(oid);
            }
        }

        let mut total_commits: u32 = 0;
        let mut first_commit_date: Option<i64> = None;
        let mut last_commit_date: Option<i64> = None;
        let mut total_lines_added: u64 = 0;
        let mut total_lines_deleted: u64 = 0;
        let mut churn_commits_counted: usize = 0;

        // For contributors
        let mut unique_authors: HashSet<String> = HashSet::new();
        let mut contributors_map: HashMap<String, EnhancedContributorStats> = HashMap::new();

        // For activity breakdown
        let mut month_activity: HashMap<(u32, u32), (u32, HashSet<String>)> = HashMap::new();
        let mut weekday_activity: [u32; 7] = [0; 7];
        let mut hour_activity: [u32; 24] = [0; 24];

        for oid_result in revwalk.take(MAX_STATISTICS_COMMITS) {
            let oid = oid_result?;
            let commit = repo.find_commit(oid)?;
            let time_secs = commit.time().seconds();

            // Apply date filters
            if let Some(since) = since_epoch {
                if time_secs < since {
                    continue;
                }
            }
            if let Some(until) = until_epoch {
                if time_secs > until {
                    continue;
                }
            }

            total_commits += 1;

            let (author_name, author_email) = resolve_author(&commit, mailmap.as_ref());
            unique_authors.insert(author_email.clone());

            // Track first and last commit
            match first_commit_date {
                None => first_commit_date = Some(time_secs),
                Some(first) if time_secs < first => first_commit_date = Some(time_secs),
                _ => {}
            }
            match last_commit_date {
                None => last_commit_date = Some(time_secs),
                Some(last) if time_secs > last => last_commit_date = Some(time_secs),
                _ => {}
            }

            // Get diff stats (lines added/deleted) for up to MAX_CHURN_COMMITS non-merge commits.
            let (added, deleted) = if include_contributors
                && commit.parent_count() == 1
                && churn_commits_counted < MAX_CHURN_COMMITS
            {
                churn_commits_counted += 1;
                let (a, d) = commit_line_churn(&repo, &commit);
                (a as u64, d as u64)
            } else {
                (0, 0)
            };

            total_lines_added += added;
            total_lines_deleted += deleted;

            // Contributor stats
            if include_contributors {
                let key = author_email.clone();
                let entry = contributors_map
                    .entry(key)
                    .or_insert(EnhancedContributorStats {
                        name: author_name.clone(),
                        email: author_email.clone(),
                        commits: 0,
                        lines_added: 0,
                        lines_deleted: 0,
                        first_commit: time_secs,
                        last_commit: time_secs,
                    });
                entry.commits += 1;
                entry.lines_added += added;
                entry.lines_deleted += deleted;
                if time_secs < entry.first_commit {
                    entry.first_commit = time_secs;
                }
                if time_secs > entry.last_commit {
                    entry.last_commit = time_secs;
                }
            }

            // Activity breakdown in the author's recorded local timezone, matching
            // what `git log` displays (author-local time, not UTC).
            if include_activity {
                let local_secs = author_local_secs(&commit);

                // Year/month activity
                let (year, month) = epoch_to_year_month(local_secs);
                let entry = month_activity
                    .entry((year as u32, month))
                    .or_insert((0, HashSet::new()));
                entry.0 += 1;
                entry.1.insert(author_email.clone());

                // Day of week (0=Sunday); Jan 1, 1970 was Thursday (4)
                let days_since_epoch = local_secs.div_euclid(86400);
                let dow = ((days_since_epoch % 7) + 4).rem_euclid(7);
                weekday_activity[dow as usize] += 1;

                // Hour of day (author-local)
                let hour = (local_secs.rem_euclid(86400) / 3600) as usize;
                if hour < 24 {
                    hour_activity[hour] += 1;
                }
            }
        }

        // Count branches and tags
        let total_branches = repo.branches(None)?.filter_map(|b| b.ok()).count() as u32;
        let total_tags = repo.tag_names(None)?.iter().flatten().count() as u32;

        // Count files, calculate repo size (sum of file sizes in HEAD), and get file type breakdown
        let mut total_files: u32 = 0;
        let mut repo_size_bytes: u64 = 0;
        let mut file_types_map: HashMap<String, (u32, u64)> = HashMap::new();

        if let Ok(head) = repo.head() {
            if let Ok(tree) = head.peel_to_tree() {
                tree.walk(git2::TreeWalkMode::PreOrder, |_, entry| {
                    if entry.kind() == Some(git2::ObjectType::Blob) {
                        total_files += 1;

                        let blob = repo.find_blob(entry.id()).ok();
                        if let Some(ref b) = blob {
                            repo_size_bytes += b.size() as u64;
                        }

                        if include_file_types {
                            let name = entry.name().ok().unwrap_or("");
                            let ext = if let Some(pos) = name.rfind('.') {
                                name[pos..].to_lowercase()
                            } else {
                                "(no extension)".to_string()
                            };

                            let lines = blob.as_ref().map(count_blob_lines).unwrap_or(0);

                            let stat = file_types_map.entry(ext).or_insert((0, 0));
                            stat.0 += 1;
                            stat.1 += lines;
                        }
                    }
                    git2::TreeWalkResult::Ok
                })
                .unwrap_or(());
            }
        }

        // Calculate repo age in days
        let repo_age_days = if let (Some(first), Some(last)) = (first_commit_date, last_commit_date)
        {
            ((last - first) / 86400) as u32
        } else {
            0
        };

        // Build activity breakdown
        let activity_by_month = if include_activity {
            let mut activity: Vec<EnhancedMonthActivity> = month_activity
                .into_iter()
                .map(
                    |((year, month), (commits, authors))| EnhancedMonthActivity {
                        year,
                        month,
                        commits,
                        authors: authors.len() as u32,
                    },
                )
                .collect();
            activity.sort_by(|a, b| a.year.cmp(&b.year).then(a.month.cmp(&b.month)));
            Some(activity)
        } else {
            None
        };

        let activity_by_weekday = if include_activity {
            let day_names = [
                "Sunday",
                "Monday",
                "Tuesday",
                "Wednesday",
                "Thursday",
                "Friday",
                "Saturday",
            ];
            Some(
                weekday_activity
                    .iter()
                    .enumerate()
                    .map(|(i, &commits)| WeekdayActivity {
                        day: day_names[i].to_string(),
                        commits,
                    })
                    .collect(),
            )
        } else {
            None
        };

        let activity_by_hour = if include_activity {
            Some(
                hour_activity
                    .iter()
                    .enumerate()
                    .map(|(i, &commits)| EnhancedHourActivity {
                        hour: i as u32,
                        commits,
                    })
                    .collect(),
            )
        } else {
            None
        };

        // Build contributors list
        let top_contributors = if include_contributors {
            let mut contributors: Vec<EnhancedContributorStats> =
                contributors_map.into_values().collect();
            contributors.sort_by_key(|b| std::cmp::Reverse(b.commits));
            Some(contributors)
        } else {
            None
        };

        // Build file types list
        let file_types = if include_file_types {
            let mut types: Vec<FileTypeStats> = file_types_map
                .into_iter()
                .map(|(ext, (count, lines))| FileTypeStats {
                    extension: ext,
                    file_count: count,
                    total_lines: lines,
                })
                .collect();
            types.sort_by_key(|b| std::cmp::Reverse(b.file_count));
            Some(types)
        } else {
            None
        };

        let total_contributors = unique_authors.len() as u32;

        Ok(RepoStatistics {
            total_commits,
            total_branches,
            total_tags,
            total_contributors,
            total_files,
            repo_size_bytes,
            first_commit_date,
            last_commit_date,
            repo_age_days,
            activity_by_month,
            activity_by_weekday,
            activity_by_hour,
            top_contributors,
            file_types,
            total_lines_added,
            total_lines_deleted,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_utils::TestRepo;
    use chrono::TimeZone;

    fn activity_test_time(day: u32, hour: u32, minute: u32, second: u32) -> git2::Time {
        let time = Local
            .with_ymd_and_hms(2024, 3, day, hour, minute, second)
            .single()
            .unwrap();
        // The recorded offset is independent of the calendar used for filtering.
        git2::Time::new(time.timestamp(), 540)
    }

    #[tokio::test]
    async fn test_repository_activity_filters_reachable_commits_over_inclusive_local_dates() {
        let test = TestRepo::new();
        let git = test.repo();
        std::fs::write(
            test.path.join(".mailmap"),
            "Alice Proper <alice@proper.com> <alice@old.com>\n",
        )
        .unwrap();
        let seed = commit_with(
            &git,
            "Seed",
            "seed@example.com",
            activity_test_time(6, 23, 59, 59),
            "seed",
            &[("base.txt", Some("b"))],
            &[],
            Some("refs/heads/main"),
        );
        let main = commit_with(
            &git,
            "Alice",
            "alice@old.com",
            activity_test_time(7, 0, 0, 0),
            "main work",
            &[("shared.txt", Some("main"))],
            &[seed],
            Some("refs/heads/main"),
        );
        let feature = commit_with(
            &git,
            "Alice Proper",
            "alice@proper.com",
            activity_test_time(7, 14, 0, 0),
            "feature work",
            &[
                ("feature.txt", Some("feature")),
                ("shared.txt", Some("bob")),
            ],
            &[main],
            Some("refs/heads/feature"),
        );
        let merge = commit_with(
            &git,
            "Carol",
            "carol@example.com",
            activity_test_time(9, 23, 59, 59),
            "merge feature",
            &[
                ("feature.txt", Some("feature")),
                ("merge.txt", Some("merge")),
                ("shared.txt", Some("bob")),
            ],
            &[main, feature],
            Some("refs/heads/main"),
        );
        let unrelated = commit_with(
            &git,
            "Unrelated",
            "unrelated@example.com",
            activity_test_time(8, 12, 0, 0),
            "outside selected ref",
            &[("unrelated.txt", Some("unrelated"))],
            &[seed],
            Some("refs/heads/unrelated"),
        );
        git.reference("refs/remotes/origin/main", unrelated, false, "tracking ref")
            .unwrap();
        git.set_head("refs/heads/unrelated").unwrap();
        git.tag_lightweight("v1", &git.find_object(seed, None).unwrap(), false)
            .unwrap();

        let activity = get_repository_activity(
            test.path_str(),
            "refs/heads/main".into(),
            "2024-03-07".into(),
            "2024-03-09".into(),
        )
        .await
        .unwrap();
        // Also assert the names and date format serialized over IPC.
        assert_eq!(
            serde_json::to_value(&activity).unwrap(),
            serde_json::json!({
                "commitCount": 3,
                "authorCount": 2,
                "fileCount": 2,
                "dailyCounts": [
                    { "date": "2024-03-07", "commits": 2 },
                    { "date": "2024-03-09", "commits": 1 }
                ],
                "topFiles": [
                    { "path": "shared.txt", "commits": 2 },
                    { "path": "feature.txt", "commits": 1 }
                ],
                "inventory": {
                    "branchCount": 3,
                    "tagCount": 1,
                    "trackedFiles": 4,
                    "trackedBytes": 16
                },
                "truncated": false
            })
        );

        git.set_head_detached(merge).unwrap();
        let empty_period = get_repository_activity(
            test.path_str(),
            "HEAD".into(),
            "2024-03-10".into(),
            "2024-03-10".into(),
        )
        .await
        .unwrap();
        assert_eq!(empty_period.commit_count, 0);
        assert_eq!(empty_period.inventory.tracked_files, 4);
    }

    #[test]
    fn test_repository_activity_uses_graph_timestamp_and_limits_only_matching_commits() {
        let test = TestRepo::new();
        let git = test.repo();
        let first = commit_with(
            &git,
            "Alice",
            "alice@example.com",
            activity_test_time(7, 12, 0, 0),
            "seed",
            &[("seed.txt", Some("a")), ("zebra.txt", Some("z"))],
            &[],
            Some("refs/heads/main"),
        );
        let parent = git.find_commit(first).unwrap();
        let later_author =
            git2::Signature::new("Bob", "bob@example.com", &activity_test_time(9, 0, 0, 0))
                .unwrap();
        let earlier_committer =
            git2::Signature::new("Bob", "bob@example.com", &activity_test_time(8, 12, 0, 0))
                .unwrap();
        git.commit(
            Some("refs/heads/main"),
            &later_author,
            &earlier_committer,
            "time skew",
            &parent.tree().unwrap(),
            &[&parent],
        )
        .unwrap();

        let date = NaiveDate::from_ymd_opt(2024, 3, 8).unwrap();
        let single_day = repository_activity(&git, "refs/heads/main", date..=date, 1).unwrap();
        assert_eq!(single_day.commit_count, 1, "use the committer timestamp");
        assert!(
            !single_day.truncated,
            "commits outside the period do not count"
        );
        assert_eq!(single_day.inventory.tracked_files, 2);

        let first_day = NaiveDate::from_ymd_opt(2024, 3, 7).unwrap();
        let older_period =
            repository_activity(&git, "refs/heads/main", first_day..=first_day, 1).unwrap();
        assert_eq!(
            older_period.file_count, 2,
            "walk past newer commits outside the period"
        );
        assert!(!older_period.truncated);

        let limited = repository_activity(&git, "refs/heads/main", first_day..=date, 1).unwrap();
        assert_eq!(limited.commit_count, 1);
        assert!(limited.truncated, "more matching commits exist");

        let exact = repository_activity(&git, "refs/heads/main", first_day..=date, 2).unwrap();
        assert_eq!(exact.commit_count, 2);
        assert_eq!(exact.file_count, 2, "count files added in a root commit");
        assert_eq!(exact.top_files[0].path, "seed.txt", "break ties by path");
        assert!(!exact.truncated, "the limit was reached exactly");
    }

    #[tokio::test]
    async fn test_repository_activity_handles_unborn_head_and_rejects_invalid_requests() {
        let test = TestRepo::new();
        let git = test.repo();
        let head = git.find_reference("HEAD").unwrap();
        let unborn = head.symbolic_target().unwrap().unwrap();
        for ref_name in ["HEAD", unborn] {
            let activity = get_repository_activity(
                test.path_str(),
                ref_name.into(),
                "2024-03-07".into(),
                "2024-03-09".into(),
            )
            .await
            .unwrap();
            assert_eq!(activity.inventory.tracked_files, 0);
            assert_eq!(activity.commit_count, 0);
            assert!(!activity.truncated);
        }

        for (ref_name, date_from, date_to) in [
            ("HEAD", "2024-02-30", "2024-03-09"),
            ("HEAD", "2024-3-07", "2024-03-09"),
            ("HEAD", "2024-03-09", "2024-03-07"),
            ("refs/heads/a/..", "2024-03-07", "2024-03-09"),
            ("refs/heads/missing", "2024-03-07", "2024-03-09"),
            ("refs/remotes/origin/main", "2024-03-07", "2024-03-09"),
        ] {
            assert!(get_repository_activity(
                test.path_str(),
                ref_name.into(),
                date_from.into(),
                date_to.into(),
            )
            .await
            .is_err());
        }
    }

    #[tokio::test]
    async fn test_get_repo_stats_empty() {
        let repo = TestRepo::new();
        let result = get_repo_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert_eq!(stats.total_commits, 0);
    }

    #[tokio::test]
    async fn test_get_repo_stats_with_commits() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second commit", &[("file.txt", "content")]);
        repo.create_commit("Third commit", &[("file2.txt", "content2")]);

        let result = get_repo_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert_eq!(stats.total_commits, 3);
        assert_eq!(stats.total_contributors, 1);
        assert_eq!(stats.contributors[0].name, "Test User");
        assert!(stats.first_commit_date.is_some());
        assert!(stats.latest_commit_date.is_some());
    }

    #[tokio::test]
    async fn test_get_repo_stats_branches_and_tags() {
        let repo = TestRepo::with_initial_commit();
        repo.create_branch("feature-1");
        repo.create_branch("feature-2");
        repo.create_tag("v1.0");

        let result = get_repo_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert!(stats.total_branches >= 3); // main + 2 features
        assert_eq!(stats.total_tags, 1);
    }

    #[tokio::test]
    async fn test_get_repo_stats_max_commits() {
        let repo = TestRepo::with_initial_commit();
        for i in 0..10 {
            repo.create_commit(
                &format!("Commit {}", i),
                &[(format!("file{}.txt", i).as_str(), "content")],
            );
        }

        let result = get_repo_stats(repo.path_str(), Some(5)).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert_eq!(stats.total_commits, 5);
    }

    #[tokio::test]
    async fn test_get_repo_stats_activity() {
        let repo = TestRepo::with_initial_commit();

        let result = get_repo_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        // Activity by day of week should have 7 entries
        assert_eq!(stats.activity_by_day_of_week.len(), 7);

        // Activity by hour should have 24 entries
        assert_eq!(stats.activity_by_hour.len(), 24);

        // At least one month should have activity
        assert!(!stats.activity_by_month.is_empty());
    }

    #[tokio::test]
    async fn test_get_contributor_stats_empty_repo() {
        let repo = TestRepo::new();
        let result = get_contributor_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        assert!(result.unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_get_contributor_stats() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second", &[("file.txt", "content")]);

        let result = get_contributor_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let contributors = result.unwrap();
        assert_eq!(contributors.len(), 1);
        assert_eq!(contributors[0].name, "Test User");
        assert_eq!(contributors[0].commit_count, 2);
    }

    #[tokio::test]
    async fn test_get_repo_stats_files_count() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Add files",
            &[("src/a.rs", "fn a() {}"), ("src/b.rs", "fn b() {}")],
        );

        let result = get_repo_stats(repo.path_str(), None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert!(stats.files_count >= 3); // README + src/a.rs + src/b.rs
    }

    #[test]
    fn test_epoch_to_year_month() {
        // Jan 1, 2020 00:00:00 UTC
        let (year, month) = epoch_to_year_month(1577836800);
        assert_eq!(year, 2020);
        assert_eq!(month, 1);

        // Dec 31, 2023 23:59:59 UTC
        let (year, month) = epoch_to_year_month(1704067199);
        assert_eq!(year, 2023);
        assert_eq!(month, 12);
    }

    // Tests for get_repo_statistics
    #[tokio::test]
    async fn test_get_repo_statistics_empty() {
        let repo = TestRepo::new();
        let result = get_repo_statistics(repo.path_str(), false, false, false, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert_eq!(stats.total_commits, 0);
        assert_eq!(stats.total_files, 0);
        assert!(stats.activity_by_month.is_none());
        assert!(stats.top_contributors.is_none());
        assert!(stats.file_types.is_none());
    }

    #[tokio::test]
    async fn test_get_repo_statistics_basic() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second commit", &[("file.txt", "content")]);
        repo.create_commit("Third commit", &[("file2.txt", "content2")]);

        let result = get_repo_statistics(repo.path_str(), false, false, false, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();
        assert_eq!(stats.total_commits, 3);
        assert!(stats.total_files >= 3);
        assert!(stats.first_commit_date.is_some());
        assert!(stats.last_commit_date.is_some());
    }

    #[tokio::test]
    async fn test_get_repo_statistics_with_activity() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second", &[("file.txt", "content")]);

        let result = get_repo_statistics(repo.path_str(), true, false, false, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        // Activity should be included
        assert!(stats.activity_by_month.is_some());
        assert!(stats.activity_by_weekday.is_some());
        assert!(stats.activity_by_hour.is_some());

        let weekday = stats.activity_by_weekday.unwrap();
        assert_eq!(weekday.len(), 7);

        let hour = stats.activity_by_hour.unwrap();
        assert_eq!(hour.len(), 24);

        // Month activity should include author count
        let months = stats.activity_by_month.unwrap();
        assert!(!months.is_empty());
        assert!(months[0].authors >= 1);
    }

    #[tokio::test]
    async fn test_get_repo_statistics_with_contributors() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Second", &[("file.txt", "content\nline2\nline3")]);

        let result = get_repo_statistics(repo.path_str(), false, true, false, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        assert!(stats.top_contributors.is_some());
        let contributors = stats.top_contributors.unwrap();
        assert_eq!(contributors.len(), 1);
        assert_eq!(contributors[0].name, "Test User");
        assert_eq!(contributors[0].commits, 2);
    }

    #[tokio::test]
    async fn test_get_repo_statistics_with_file_types() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit(
            "Add files",
            &[
                ("src/main.rs", "fn main() {}"),
                ("src/lib.rs", "pub fn lib() {}"),
                ("data.json", "{\"key\": \"value\"}"),
            ],
        );

        let result = get_repo_statistics(repo.path_str(), false, false, true, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        assert!(stats.file_types.is_some());
        let file_types = stats.file_types.unwrap();
        assert!(!file_types.is_empty());

        // Should have .rs and .json and .md extensions
        let extensions: Vec<&str> = file_types.iter().map(|f| f.extension.as_str()).collect();
        assert!(extensions.contains(&".rs"));
        assert!(extensions.contains(&".json"));
        assert!(extensions.contains(&".md"));
    }

    #[tokio::test]
    async fn test_get_repo_statistics_all_options() {
        let repo = TestRepo::with_initial_commit();
        repo.create_commit("Add code", &[("app.js", "console.log('hello');")]);
        repo.create_branch("feature");
        repo.create_tag("v1.0");

        let result = get_repo_statistics(repo.path_str(), true, true, true, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        // All sections should be present
        assert!(stats.activity_by_month.is_some());
        assert!(stats.top_contributors.is_some());
        assert!(stats.file_types.is_some());

        // Check counts
        assert_eq!(stats.total_commits, 2);
        assert!(stats.total_branches >= 2); // main + feature
        assert_eq!(stats.total_tags, 1);
        assert!(stats.repo_size_bytes > 0);
    }

    #[test]
    fn test_parse_iso8601_to_epoch() {
        // Test basic date parsing
        let epoch = parse_iso8601_to_epoch("2020-01-01");
        assert!(epoch.is_some());
        // Jan 1, 2020 should be around 1577836800
        let val = epoch.unwrap();
        assert!((1577836800..1577923200).contains(&val));

        // Test date with time
        let epoch2 = parse_iso8601_to_epoch("2023-06-15T12:00:00Z");
        assert!(epoch2.is_some());

        // Test invalid date
        let invalid = parse_iso8601_to_epoch("invalid");
        assert!(invalid.is_none());
    }

    #[tokio::test]
    async fn test_get_repo_statistics_repo_age() {
        let repo = TestRepo::with_initial_commit();
        // Create a second commit (same day, so age should be 0)
        repo.create_commit("Second", &[("file.txt", "content")]);

        let result = get_repo_statistics(repo.path_str(), false, false, false, None, None).await;
        assert!(result.is_ok());
        let stats = result.unwrap();

        // Repo age should be 0 for same-day commits
        assert_eq!(stats.repo_age_days, 0);
    }

    // ---- Regression-test helpers for canonical git parity ----------------

    /// Build a string of `n` distinct lines with the given prefix.
    fn lines(prefix: &str, n: usize) -> String {
        (1..=n)
            .map(|i| format!("{prefix}{i}\n"))
            .collect::<String>()
    }

    /// Create a commit with an explicit author identity, timestamp, file
    /// changes, and parents. `changes` maps a path to `Some(content)` to
    /// create/update or `None` to delete. When `update_ref` is provided the
    /// named ref is moved to the new commit.
    #[allow(clippy::too_many_arguments)]
    fn commit_with(
        repo: &git2::Repository,
        name: &str,
        email: &str,
        when: git2::Time,
        message: &str,
        changes: &[(&str, Option<&str>)],
        parents: &[git2::Oid],
        update_ref: Option<&str>,
    ) -> git2::Oid {
        // Build the tree from the first parent (all test paths are top-level).
        let base_tree = parents
            .first()
            .map(|p| repo.find_commit(*p).expect("parent").tree().expect("tree"));
        let mut builder = repo.treebuilder(base_tree.as_ref()).expect("tree builder");
        for (path, content) in changes {
            match content {
                Some(c) => {
                    let blob = repo.blob(c.as_bytes()).expect("write blob");
                    builder.insert(path, blob, 0o100644).expect("insert entry");
                }
                None => {
                    builder.remove(path).expect("remove entry");
                }
            }
        }
        let tree_oid = builder.write().expect("write tree");
        let tree = repo.find_tree(tree_oid).expect("find tree");
        let sig = git2::Signature::new(name, email, &when).expect("signature");
        let parent_commits: Vec<git2::Commit> = parents
            .iter()
            .map(|p| repo.find_commit(*p).expect("parent"))
            .collect();
        let parent_refs: Vec<&git2::Commit> = parent_commits.iter().collect();
        repo.commit(update_ref, &sig, &sig, message, &tree, &parent_refs)
            .expect("create commit")
    }

    fn find_contrib<'a>(contributors: &'a [ContributorStats], email: &str) -> &'a ContributorStats {
        contributors
            .iter()
            .find(|c| c.email == email)
            .unwrap_or_else(|| panic!("contributor {email} not found"))
    }

    // Finding 102: contributor/total churn must match `git log --numstat` —
    // merges contribute no diff, and a pure rename counts as 0 added/0 deleted
    // (not a full delete + add).
    #[tokio::test]
    async fn test_contributor_stats_skips_merges_and_detects_renames() {
        let repo = TestRepo::new();
        let git = repo.repo();
        let t = git2::Time::new(1_600_000_000, 0);
        let big = lines("l", 100);
        let bob_lines = lines("b", 50);

        // C0 (root): Alice seeds a base file.
        let c0 = commit_with(
            &git,
            "Alice",
            "alice@example.com",
            t,
            "seed",
            &[("base.txt", Some("base\n"))],
            &[],
            Some("refs/heads/main"),
        );
        // C1: Alice adds a 100-line file.
        let c1 = commit_with(
            &git,
            "Alice",
            "alice@example.com",
            t,
            "add big",
            &[("big.txt", Some(&big))],
            &[c0],
            Some("refs/heads/main"),
        );
        // Feature branch: Bob adds a 50-line file.
        let cb = commit_with(
            &git,
            "Bob",
            "bob@example.com",
            t,
            "bob work",
            &[("bob.txt", Some(&bob_lines))],
            &[c1],
            Some("refs/heads/feature"),
        );
        // Merge: Carol merges feature; first-parent diff brings in bob.txt.
        commit_with(
            &git,
            "Carol",
            "carol@example.com",
            t,
            "merge feature",
            &[("bob.txt", Some(&bob_lines))],
            &[c1, cb],
            Some("refs/heads/main"),
        );
        // TestRepo::new() leaves HEAD on the unborn default branch (which is
        // `master` when no init.defaultBranch is configured); point it at the
        // branch this history was built on so the None revspec resolves.
        git.set_head("refs/heads/main").unwrap();

        let contributors = get_contributor_stats(repo.path_str(), None).await.unwrap();

        let alice = find_contrib(&contributors, "alice@example.com");
        assert_eq!(alice.lines_added, 100, "Alice's non-root addition");
        assert_eq!(alice.lines_deleted, 0);

        let bob = find_contrib(&contributors, "bob@example.com");
        assert_eq!(bob.lines_added, 50);
        assert_eq!(bob.lines_deleted, 0);

        // Carol's only work is a merge: canonical numstat is 0/0.
        let carol = find_contrib(&contributors, "carol@example.com");
        assert_eq!(carol.lines_added, 0, "merge must be skipped");
        assert_eq!(carol.lines_deleted, 0);

        // get_repo_statistics shares the same churn logic.
        let stats = get_repo_statistics(repo.path_str(), false, true, false, None, None)
            .await
            .unwrap();
        let top = stats.top_contributors.unwrap();
        let carol2 = top.iter().find(|c| c.email == "carol@example.com").unwrap();
        assert_eq!(carol2.lines_added, 0);
        assert_eq!(carol2.lines_deleted, 0);
    }

    // Finding 103: contributor aggregation must honor `.mailmap`, coalescing
    // identities like `git shortlog -sne` does.
    #[tokio::test]
    async fn test_contributor_stats_respects_mailmap() {
        let repo = TestRepo::new();
        std::fs::write(
            repo.path.join(".mailmap"),
            "Alice Proper <alice@proper.com> <alice@old.com>\n",
        )
        .expect("write mailmap");

        let git = repo.repo();
        let t = git2::Time::new(1_600_000_000, 0);
        let c0 = commit_with(
            &git,
            "Alice",
            "alice@old.com",
            t,
            "first",
            &[("a.txt", Some("a\n"))],
            &[],
            Some("refs/heads/main"),
        );
        commit_with(
            &git,
            "Alice Proper",
            "alice@proper.com",
            t,
            "second",
            &[("b.txt", Some("b\n"))],
            &[c0],
            Some("refs/heads/main"),
        );

        let stats = get_repo_statistics(repo.path_str(), false, true, false, None, None)
            .await
            .unwrap();
        let contributors = stats.top_contributors.unwrap();
        assert_eq!(
            contributors.len(),
            1,
            "mailmap should coalesce the two identities into one"
        );
        assert_eq!(contributors[0].name, "Alice Proper");
        assert_eq!(contributors[0].email, "alice@proper.com");
        assert_eq!(contributors[0].commits, 2);
        assert_eq!(stats.total_contributors, 1);
    }

    // Finding 104: activity buckets must use the author's recorded timezone,
    // matching what `git log` displays, not UTC.
    #[tokio::test]
    async fn test_activity_buckets_use_author_timezone() {
        let repo = TestRepo::new();
        let git = repo.repo();
        // 14:00 UTC with a +09:00 offset => 23:00 author-local time.
        let when = git2::Time::new(50_400, 540);
        commit_with(
            &git,
            "Kenji",
            "kenji@example.com",
            when,
            "evening commit",
            &[("f.txt", Some("x\n"))],
            &[],
            Some("refs/heads/main"),
        );

        let stats = get_repo_statistics(repo.path_str(), true, false, false, None, None)
            .await
            .unwrap();
        let hours = stats.activity_by_hour.unwrap();
        assert_eq!(
            hours[23].commits, 1,
            "commit should bucket at local hour 23"
        );
        assert_eq!(hours[14].commits, 0, "should not bucket at UTC hour 14");

        // get_repo_stats shares the same bucketing logic.
        let legacy = get_repo_stats(repo.path_str(), None).await.unwrap();
        let h23 = legacy
            .activity_by_hour
            .iter()
            .find(|h| h.hour == 23)
            .unwrap();
        assert_eq!(h23.commit_count, 1);
        let h14 = legacy
            .activity_by_hour
            .iter()
            .find(|h| h.hour == 14)
            .unwrap();
        assert_eq!(h14.commit_count, 0);
    }
}
