//! WebView2 memory lifecycle manager (Windows) with cross-platform state machine.
//!
//! Reduces idle and tray/background memory usage on Windows by transitioning the
//! WebView2 renderer through:
//! `Normal` <-> `Low` (`SetMemoryUsageTargetLevel(LOW)` after 30 s unfocused/minimized)
//! -> `Suspended` (`TrySuspend` after 60 s hidden in tray)
//! -> `Resume()` + `SetMemoryUsageTargetLevel(NORMAL)` on restore/focus.
//!
//! All pending timers and in-flight `TrySuspend` callbacks are guarded by a
//! monotonic `AtomicU64` generation counter so focus/restore events immediately
//! cancel stale transitions without races.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Delay before lowering WebView2 memory target after losing focus or minimizing.
pub const LOW_MEMORY_DELAY: Duration = Duration::from_secs(30);

/// Delay before attempting `TrySuspend` after hiding the window to the system tray.
pub const SUSPEND_DELAY: Duration = Duration::from_secs(60);

/// Current memory target state of the main WebView.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryTargetState {
    Normal,
    Low,
    Suspended,
}

/// Pure lifecycle action produced by state machine transitions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleAction {
    NoOp,
    SetMemoryLevelLow,
    SetMemoryLevelNormal,
    TrySuspend { generation: u64 },
    ResumeAndSetNormal,
}

/// Result of transitioning into the hidden-in-tray state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HiddenTransition {
    pub immediate: LifecycleAction,
    pub suspend_generation: Option<u64>,
}

#[derive(Debug, Clone, Copy)]
struct InnerState {
    state: MemoryTargetState,
    hidden: bool,
}

impl Default for InnerState {
    fn default() -> Self {
        Self {
            state: MemoryTargetState::Normal,
            hidden: false,
        }
    }
}

/// Platform-independent, deterministic state machine backing `WebViewLifecycleManager`.
#[derive(Debug, Default)]
pub struct LifecycleCore {
    inner: Mutex<InnerState>,
    generation: AtomicU64,
}

impl LifecycleCore {
    /// Creates a new lifecycle core starting in `MemoryTargetState::Normal`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the current memory target state.
    pub fn state(&self) -> MemoryTargetState {
        self.lock_inner().state
    }

    /// Returns whether the window is currently marked as hidden in the tray.
    pub fn is_hidden(&self) -> bool {
        self.lock_inner().hidden
    }

    /// Returns the current monotonic generation counter.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Called when the window loses focus or is minimized.
    ///
    /// While `hidden == true`, this is a strict no-op without bumping the
    /// generation counter so asynchronous `WM_ACTIVATE(WA_INACTIVE)` events
    /// emitted by Windows after `window.hide()` cannot cancel the 60 s
    /// `TrySuspend` timer.
    pub fn on_background_inactive(&self) -> Option<u64> {
        let inner = self.lock_inner();
        if inner.hidden || inner.state != MemoryTargetState::Normal {
            return None;
        }
        let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        Some(next_gen)
    }

    /// Called when the 30 s low-memory timer expires.
    ///
    /// Never emits `SetMemoryLevelLow` while `Suspended` or if the generation
    /// counter has changed.
    pub fn on_low_timer_fired(&self, expected_gen: u64) -> LifecycleAction {
        let mut inner = self.lock_inner();
        if self.generation.load(Ordering::SeqCst) != expected_gen {
            return LifecycleAction::NoOp;
        }
        if inner.state != MemoryTargetState::Normal {
            return LifecycleAction::NoOp;
        }
        inner.state = MemoryTargetState::Low;
        LifecycleAction::SetMemoryLevelLow
    }

    /// Called immediately after `window.hide()` moves the app to the tray.
    ///
    /// Marks `hidden = true`, bumps the generation counter, transitions
    /// `Normal -> Low` immediately (never calling `SetMemoryUsageTargetLevel`
    /// if already `Suspended`), and schedules `TrySuspend` for `SUSPEND_DELAY`.
    pub fn on_hidden(&self) -> HiddenTransition {
        let mut inner = self.lock_inner();
        if inner.hidden && inner.state == MemoryTargetState::Suspended {
            return HiddenTransition {
                immediate: LifecycleAction::NoOp,
                suspend_generation: None,
            };
        }

        inner.hidden = true;
        let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

        match inner.state {
            MemoryTargetState::Normal => {
                inner.state = MemoryTargetState::Low;
                HiddenTransition {
                    immediate: LifecycleAction::SetMemoryLevelLow,
                    suspend_generation: Some(next_gen),
                }
            }
            MemoryTargetState::Low => HiddenTransition {
                immediate: LifecycleAction::NoOp,
                suspend_generation: Some(next_gen),
            },
            MemoryTargetState::Suspended => HiddenTransition {
                immediate: LifecycleAction::NoOp,
                suspend_generation: None,
            },
        }
    }

    /// Called when the 60 s tray suspend timer expires.
    pub fn on_suspend_timer_fired(&self, expected_gen: u64) -> LifecycleAction {
        let inner = self.lock_inner();
        if self.generation.load(Ordering::SeqCst) != expected_gen || !inner.hidden {
            return LifecycleAction::NoOp;
        }
        if inner.state == MemoryTargetState::Suspended {
            return LifecycleAction::NoOp;
        }
        LifecycleAction::TrySuspend {
            generation: expected_gen,
        }
    }

    /// Called from `TrySuspendCompletedHandler` when `TrySuspend` finishes.
    ///
    /// If `is_successful == false`, keeps the current state (`Low`) with no
    /// retry loop. If `is_successful == true` but the generation has already
    /// diverged (e.g. the user restored/focused the window while `TrySuspend`
    /// was in flight), immediately requests `ResumeAndSetNormal`.
    pub fn on_try_suspend_completed(
        &self,
        expected_gen: u64,
        is_successful: bool,
    ) -> LifecycleAction {
        let mut inner = self.lock_inner();
        if !is_successful {
            return LifecycleAction::NoOp;
        }

        if self.generation.load(Ordering::SeqCst) == expected_gen && inner.hidden {
            inner.state = MemoryTargetState::Suspended;
            LifecycleAction::NoOp
        } else {
            inner.state = MemoryTargetState::Normal;
            LifecycleAction::ResumeAndSetNormal
        }
    }

    /// Called when the window is restored from the tray or regains focus.
    ///
    /// Clears `hidden`, bumps the generation immediately to cancel any pending
    /// timer or stale `TrySuspend` completion, and guarantees `Resume()` runs
    /// before `SetMemoryUsageTargetLevel(NORMAL)` when transitioning out of
    /// `Suspended`.
    pub fn on_restored(&self) -> LifecycleAction {
        let mut inner = self.lock_inner();
        inner.hidden = false;
        self.generation.fetch_add(1, Ordering::SeqCst);

        match inner.state {
            MemoryTargetState::Suspended => {
                inner.state = MemoryTargetState::Normal;
                LifecycleAction::ResumeAndSetNormal
            }
            MemoryTargetState::Low => {
                inner.state = MemoryTargetState::Normal;
                LifecycleAction::SetMemoryLevelNormal
            }
            MemoryTargetState::Normal => LifecycleAction::NoOp,
        }
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, InnerState> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Managed Tauri state coordinating WebView2 memory lifecycle transitions.
#[derive(Debug, Clone, Default)]
pub struct WebViewLifecycleManager {
    core: Arc<LifecycleCore>,
}

impl WebViewLifecycleManager {
    /// Creates a new manager instance.
    pub fn new() -> Self {
        Self::default()
    }

    /// Handles window focus changes (`WindowEvent::Focused`).
    pub fn on_focus_changed(&self, window: &tauri::WebviewWindow, focused: bool) {
        if focused {
            self.on_restored(window);
        } else {
            self.schedule_low_if_needed(window);
        }
    }

    /// Handles window minimization (`WindowEvent::Resized` when `is_minimized()`).
    pub fn on_minimized(&self, window: &tauri::WebviewWindow) {
        self.schedule_low_if_needed(window);
    }

    /// Handles hiding the window to the system tray (`window.hide()`).
    pub fn on_hidden(&self, window: &tauri::WebviewWindow) {
        let transition = self.core.on_hidden();
        if transition.immediate != LifecycleAction::NoOp {
            platform::apply_action(window, &self.core, transition.immediate);
        }
        if let Some(expected_gen) = transition.suspend_generation {
            platform::schedule_suspend(window, &self.core, expected_gen);
        }
    }

    /// Handles restoring/showing the window from the tray or regaining focus.
    pub fn on_restored(&self, window: &tauri::WebviewWindow) {
        let action = self.core.on_restored();
        if action != LifecycleAction::NoOp {
            platform::apply_action(window, &self.core, action);
        }
    }

    fn schedule_low_if_needed(&self, window: &tauri::WebviewWindow) {
        if let Some(expected_gen) = self.core.on_background_inactive() {
            platform::schedule_low(window, &self.core, expected_gen);
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::sync::Arc;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    use super::{LifecycleAction, LifecycleCore, LOW_MEMORY_DELAY, SUSPEND_DELAY};

    pub(super) fn schedule_low(
        window: &tauri::WebviewWindow,
        core: &Arc<LifecycleCore>,
        expected_gen: u64,
    ) {
        let window = window.clone();
        let core = Arc::clone(core);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LOW_MEMORY_DELAY).await;
            let action = core.on_low_timer_fired(expected_gen);
            if action != LifecycleAction::NoOp {
                apply_action(&window, &core, action);
            }
        });
    }

    pub(super) fn schedule_suspend(
        window: &tauri::WebviewWindow,
        core: &Arc<LifecycleCore>,
        expected_gen: u64,
    ) {
        let window = window.clone();
        let core = Arc::clone(core);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SUSPEND_DELAY).await;
            let action = core.on_suspend_timer_fired(expected_gen);
            if action != LifecycleAction::NoOp {
                apply_action(&window, &core, action);
            }
        });
    }

    pub(super) fn apply_action(
        window: &tauri::WebviewWindow,
        core: &Arc<LifecycleCore>,
        action: LifecycleAction,
    ) {
        let core = Arc::clone(core);
        let window_for_cb = window.clone();
        if let Err(err) = window.with_webview(move |platform_webview| {
            let webview: ICoreWebView2 = match unsafe {
                platform_webview.controller().CoreWebView2()
            } {
                Ok(wv) => wv,
                Err(err) => {
                    tracing::debug!("WebView2 lifecycle: failed to obtain ICoreWebView2: {err}");
                    return;
                }
            };

            match action {
                LifecycleAction::NoOp => {}
                LifecycleAction::SetMemoryLevelLow => {
                    set_memory_level(&webview, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
                }
                LifecycleAction::SetMemoryLevelNormal => {
                    set_memory_level(&webview, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
                LifecycleAction::ResumeAndSetNormal => {
                    resume_and_set_normal(&webview);
                }
                LifecycleAction::TrySuspend { generation } => {
                    try_suspend(&webview, window_for_cb, core, generation);
                }
            }
        }) {
            tracing::debug!("WebView2 lifecycle: with_webview failed: {err}");
        }
    }

    fn set_memory_level(webview: &ICoreWebView2, level: COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL) {
        match webview.cast::<ICoreWebView2_19>() {
            Ok(wv19) => {
                if let Err(err) = unsafe { wv19.SetMemoryUsageTargetLevel(level) } {
                    tracing::debug!(
                        "WebView2 lifecycle: SetMemoryUsageTargetLevel({:?}) failed: {err}",
                        level
                    );
                }
            }
            Err(err) => {
                tracing::debug!(
                    "WebView2 lifecycle: ICoreWebView2_19 unavailable on this runtime: {err}"
                );
            }
        }
    }

    fn resume_and_set_normal(webview: &ICoreWebView2) {
        match webview.cast::<ICoreWebView2_3>() {
            Ok(wv3) => match unsafe { wv3.Resume() } {
                Ok(()) => {
                    tracing::debug!("WebView2 lifecycle: Resume() succeeded");
                    set_memory_level(webview, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
                Err(err) => {
                    tracing::debug!("WebView2 lifecycle: Resume() failed: {err}");
                }
            },
            Err(err) => {
                tracing::debug!(
                    "WebView2 lifecycle: ICoreWebView2_3 unavailable for Resume(): {err}"
                );
            }
        }
    }

    fn try_suspend(
        webview: &ICoreWebView2,
        window: tauri::WebviewWindow,
        core: Arc<LifecycleCore>,
        expected_gen: u64,
    ) {
        let wv3 = match webview.cast::<ICoreWebView2_3>() {
            Ok(wv3) => wv3,
            Err(err) => {
                tracing::debug!(
                    "WebView2 lifecycle: ICoreWebView2_3 unavailable for TrySuspend(): {err}"
                );
                return;
            }
        };

        let core_for_cb = Arc::clone(&core);
        let handler = TrySuspendCompletedHandler::create(Box::new(
            move |error_code: windows_core::Result<()>, is_successful: bool| {
                if let Err(err) = error_code {
                    tracing::debug!("WebView2 lifecycle: TrySuspend completed with error: {err}");
                    let _ = core_for_cb.on_try_suspend_completed(expected_gen, false);
                    return Ok(());
                }

                if !is_successful {
                    tracing::debug!("WebView2 lifecycle: TrySuspend declined; keeping Low state");
                    let _ = core_for_cb.on_try_suspend_completed(expected_gen, false);
                    return Ok(());
                }

                let follow_up = core_for_cb.on_try_suspend_completed(expected_gen, true);
                if follow_up == LifecycleAction::ResumeAndSetNormal {
                    tracing::debug!("WebView2 lifecycle: late TrySuspend after restore; resuming");
                    apply_action(&window, &core_for_cb, LifecycleAction::ResumeAndSetNormal);
                } else {
                    tracing::debug!("WebView2 lifecycle: WebView2 suspended successfully");
                }
                Ok(())
            },
        ));

        if let Err(err) = unsafe { wv3.TrySuspend(&handler) } {
            tracing::debug!("WebView2 lifecycle: TrySuspend() call failed: {err}");
            let _ = core.on_try_suspend_completed(expected_gen, false);
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use std::sync::Arc;

    use super::{LifecycleAction, LifecycleCore};

    pub(super) fn schedule_low(
        _window: &tauri::WebviewWindow,
        _core: &Arc<LifecycleCore>,
        _expected_gen: u64,
    ) {
    }

    pub(super) fn schedule_suspend(
        _window: &tauri::WebviewWindow,
        _core: &Arc<LifecycleCore>,
        _expected_gen: u64,
    ) {
    }

    pub(super) fn apply_action(
        _window: &tauri::WebviewWindow,
        _core: &Arc<LifecycleCore>,
        _action: LifecycleAction,
    ) {
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_to_low_to_suspended_to_resume_normal() {
        let core = LifecycleCore::new();
        assert_eq!(core.state(), MemoryTargetState::Normal);
        assert!(!core.is_hidden());

        // Focus lost schedules Low transition.
        let low_gen = core
            .on_background_inactive()
            .expect("should schedule low timer");
        assert_eq!(
            core.on_low_timer_fired(low_gen),
            LifecycleAction::SetMemoryLevelLow
        );
        assert_eq!(core.state(), MemoryTargetState::Low);

        // Hiding to tray keeps Low (no redundant SetMemoryLevelLow) and schedules TrySuspend.
        let hidden = core.on_hidden();
        assert_eq!(hidden.immediate, LifecycleAction::NoOp);
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        assert!(core.is_hidden());

        // 60 s timer fires -> TrySuspend.
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::TrySuspend {
                generation: suspend_gen
            }
        );
        // State stays Low until TrySuspendCompletedHandler reports success.
        assert_eq!(core.state(), MemoryTargetState::Low);

        // TrySuspend succeeds with matching generation -> Suspended.
        assert_eq!(
            core.on_try_suspend_completed(suspend_gen, true),
            LifecycleAction::NoOp
        );
        assert_eq!(core.state(), MemoryTargetState::Suspended);

        // Restoring from Suspended must Resume before setting Normal.
        assert_eq!(core.on_restored(), LifecycleAction::ResumeAndSetNormal);
        assert_eq!(core.state(), MemoryTargetState::Normal);
        assert!(!core.is_hidden());
    }

    #[test]
    fn pending_low_and_suspend_timers_cancelled_by_generation_bump() {
        let core = LifecycleCore::new();

        // Schedule 30 s Low timer, then restore before it fires.
        let low_gen = core
            .on_background_inactive()
            .expect("should schedule low timer");
        assert_eq!(core.on_restored(), LifecycleAction::NoOp);
        assert_eq!(core.on_low_timer_fired(low_gen), LifecycleAction::NoOp);
        assert_eq!(core.state(), MemoryTargetState::Normal);

        // Hide to tray (Normal -> Low + 60 s suspend timer), then restore before 60 s.
        let hidden = core.on_hidden();
        assert_eq!(hidden.immediate, LifecycleAction::SetMemoryLevelLow);
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        assert_eq!(core.state(), MemoryTargetState::Low);

        assert_eq!(core.on_restored(), LifecycleAction::SetMemoryLevelNormal);
        assert_eq!(core.state(), MemoryTargetState::Normal);
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::NoOp
        );
    }

    #[test]
    fn hidden_preserves_suspend_timer_across_focus_lost_and_minimize() {
        let core = LifecycleCore::new();

        let hidden = core.on_hidden();
        assert_eq!(hidden.immediate, LifecycleAction::SetMemoryLevelLow);
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        let gen_after_hide = core.generation();

        // Simulate asynchronous WM_ACTIVATE(WA_INACTIVE) and minimize events after hide().
        assert_eq!(core.on_background_inactive(), None);
        assert_eq!(core.on_background_inactive(), None);
        assert_eq!(core.generation(), gen_after_hide);
        assert!(core.is_hidden());

        // 60 s timer must still fire TrySuspend with the original generation.
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::TrySuspend {
                generation: suspend_gen
            }
        );
    }

    #[test]
    fn late_try_suspend_completion_after_restore_triggers_resume_and_normal() {
        let core = LifecycleCore::new();

        let hidden = core.on_hidden();
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::TrySuspend {
                generation: suspend_gen
            }
        );

        // User restores the window while TrySuspend is still in flight.
        assert_eq!(core.on_restored(), LifecycleAction::SetMemoryLevelNormal);
        assert_eq!(core.state(), MemoryTargetState::Normal);
        assert!(!core.is_hidden());

        // TrySuspendCompletedHandler fires late with is_successful == true.
        assert_eq!(
            core.on_try_suspend_completed(suspend_gen, true),
            LifecycleAction::ResumeAndSetNormal
        );
        assert_eq!(core.state(), MemoryTargetState::Normal);
    }

    #[test]
    fn declined_try_suspend_stays_low_without_retry() {
        let core = LifecycleCore::new();

        let hidden = core.on_hidden();
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::TrySuspend {
                generation: suspend_gen
            }
        );

        assert_eq!(
            core.on_try_suspend_completed(suspend_gen, false),
            LifecycleAction::NoOp
        );
        assert_eq!(core.state(), MemoryTargetState::Low);
        assert!(core.is_hidden());
    }

    #[test]
    fn never_calls_set_memory_usage_target_level_while_suspended() {
        let core = LifecycleCore::new();

        let hidden = core.on_hidden();
        let suspend_gen = hidden
            .suspend_generation
            .expect("should schedule suspend timer");
        assert_eq!(
            core.on_suspend_timer_fired(suspend_gen),
            LifecycleAction::TrySuspend {
                generation: suspend_gen
            }
        );
        assert_eq!(
            core.on_try_suspend_completed(suspend_gen, true),
            LifecycleAction::NoOp
        );
        assert_eq!(core.state(), MemoryTargetState::Suspended);

        // None of these events may emit SetMemoryLevelLow or SetMemoryLevelNormal while Suspended.
        assert_eq!(core.on_background_inactive(), None);
        assert_eq!(
            core.on_low_timer_fired(core.generation()),
            LifecycleAction::NoOp
        );
        let re_hidden = core.on_hidden();
        assert_eq!(re_hidden.immediate, LifecycleAction::NoOp);
        assert_eq!(re_hidden.suspend_generation, None);
        assert_eq!(
            core.on_suspend_timer_fired(core.generation()),
            LifecycleAction::NoOp
        );

        // Leaving Suspended must always use ResumeAndSetNormal (never bare SetMemoryLevelNormal).
        assert_eq!(core.on_restored(), LifecycleAction::ResumeAndSetNormal);
        assert_eq!(core.state(), MemoryTargetState::Normal);
    }
}
