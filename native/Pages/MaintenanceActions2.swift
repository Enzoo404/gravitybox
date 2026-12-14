import Cocoa

extension CachePage {

    func quitAntigravityAndRestore(snapshotId: String) {
        guard let app else { return }
        setBusy(true)
        app.suppressLifecycleAutoQuit(seconds: 90.0)
        setFeedback(L10n.t("maintenance.simple.status_restarting_undo"), color: Design.secondary)

        app.quitAntigravityAndWaitDetailed { [weak self] result in
            guard let self else { return }
            self.app?.suppressLifecycleAutoQuit(seconds: 90.0)
            switch result {
            case .exited:
                self.executeRestoreRequest(snapshotId: snapshotId, restartAfter: true)
            case .uiStillRunning:
                self.setBusy(false)
                let msg = L10n.t("maintenance.restore.quit_body")
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            case .detachedDaemonsRemaining(let kinds, let pids):
                self.setBusy(false)
                let msg = L10n.t("maintenance.error.detached_daemons_remaining", [
                    "kinds": Assistant.formatDetachedDaemonKinds(kinds),
                    "pids": Assistant.formatDetachedDaemonPids(pids)
                ])
                self.setFeedback(msg, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(msg, error: true)
                self.fetch(force: true)
            }
        }
    }

    func executeRestoreRequest(snapshotId: String, restartAfter: Bool) {
        guard let app else { return }
        setBusy(true)
        if restartAfter {
            app.suppressLifecycleAutoQuit(seconds: 90.0)
        } else {
            setFeedback(L10n.t("maintenance.simple.status_undoing"), color: Design.secondary)
        }
        app.bridge.send(["command": "maintenance_restore", "snapshotId": snapshotId]) { [weak self] response in
            guard let self else { return }
            self.setBusy(false)
            switch response {
            case .failure(let error):
                self.setFeedback(error.localizedDescription, color: accessibleWarningColor(), isError: true)
                self.app?.showMessage(error.localizedDescription, error: true)
                self.fetch(force: true)
                if restartAfter {
                    self.relaunchAntigravityAndSyncState(delay: 0.5)
                }
            case .success(let value):
                let msg = (value["message"] as? String) ?? L10n.t("maintenance.simple.success_undone")
                self.setFeedback(msg, color: Design.secondary)
                self.app?.showMessage(msg)
                self.fetch(force: true)
                self.app?.overview?.fetch()
                self.app?.usagePage?.fetch(force: true)
                if restartAfter {
                    self.relaunchAntigravityAndSyncState(delay: 0.6)
                }
            }
        }
    }
}
