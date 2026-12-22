import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFileSync, execSync } from 'child_process';
import { ExtConfig, logError, loadOrCreateConfig, saveConfig } from './local_configuration';

function toBashPath(p: string): string {
    return p.replace(/\\/g, '/');
}

/** single-quote for bash: `it's` → `'it'\''s'` */
function bashQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * terminal.sendText sometimes swallows the first character(s) (e.g. `git status` → `it status`).
 * Workaround: lead with a few spaces — the shell ignores them, so losing one is harmless.
 */
const SEND_TEXT_PAD = '   ';
function sendText(terminal: vscode.Terminal, text: string, run: boolean): void {
    terminal.sendText(SEND_TEXT_PAD + text, run);
}

/** All matches of `name` on PATH, in PATH order (`where` on Windows can return several). */
function findAllInPath(name: string): string[] {
    try {
        const cmd = process.platform === 'win32' ? `where ${name}` : `which -a ${name}`;
        return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
            .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

function findExecutableInPath(name: string): string | undefined {
    return findAllInPath(name)[0];
}

/** True for the WSL launcher (C:\Windows\System32\bash.exe, WindowsApps\bash.exe) — not Git Bash. */
function isWslBash(p: string): boolean {
    if (process.platform !== 'win32') { return false; }
    const lower = path.normalize(p).toLowerCase();
    const sysRoot = path.normalize(process.env.SystemRoot ?? 'C:\\Windows').toLowerCase();
    return lower.startsWith(sysRoot + path.sep) || lower.includes(`${path.sep}windowsapps${path.sep}`);
}

function isUsableBash(p: string | undefined): p is string {
    return !!p && fs.existsSync(p) && !isWslBash(p);
}

export function activate(context: vscode.ExtensionContext) {
    console.log('Congratulations, your extension "gitextensionwrap" is now active!');

    // const helloDisposable = vscode.commands.registerCommand('gitextensionwrap.helloWorld', () => {
    //     vscode.window.showInformationMessage('GitShortcuts Extension Active!');
    // });

    vscode.commands.registerCommand('gitextensionwrap.openGitBash', async (uri: vscode.Uri) => {
        let targetPath: string;

        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            targetPath = vscode.workspace.workspaceFolders[0].uri.fsPath;
        } else if (uri) {
            try {
                const stat = fs.statSync(uri.fsPath);
                targetPath = stat.isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
            } catch (err) {
                vscode.window.showErrorMessage('Git Shortcuts: failed to read selected path.');
                return;
            }
        } else {
            vscode.window.showErrorMessage('No folder selected and no workspace open.');
            return;
        }

        try {
            const config = loadOrCreateConfig(targetPath);
            const gitExe = config['git-exe'];
            const bashExe = config['bash-exe'];

            // fs.writeFileSync(path.join(targetPath, `debug.log`), (JSON.stringify(await vscode.commands.getCommands())), 'utf8');
            let file_path_main_log = path.join(targetPath, `${config['main-branch-name']}`);
            let file_path_temp_log = path.join(targetPath, `${config['local-branch-name']}`);
            let the_vscode_diff: vscode.Tab | null = null;
            if (fs.existsSync(file_path_main_log) && fs.existsSync(file_path_temp_log)) {
                await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(file_path_main_log), vscode.Uri.file(file_path_temp_log), 'Main Log ↔ Local Log');
                the_vscode_diff = vscode.window.tabGroups.activeTabGroup.activeTab ?? null;
                // await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
            }
            let maybe_shellPath = isUsableBash(bashExe) ? bashExe : '';
            if (!maybe_shellPath) {
                // 1. Try bash from PATH, skipping the WSL launcher (System32\bash.exe)
                let detected_bash_exe = findAllInPath('bash').find(isUsableBash);
                // 2. Derive bash from git's installation root (Git\cmd\git.exe → Git\bin\bash.exe)
                if (!detected_bash_exe) {
                    const gitCandidates = [gitExe, ...findAllInPath('git')].filter(g => !!g && fs.existsSync(g));
                    for (const detected_git_exe of gitCandidates) {
                        const gitRoot = path.dirname(path.dirname(detected_git_exe));
                        detected_bash_exe = ['bin\\bash.exe', 'usr\\bin\\bash.exe']
                            .map(c => path.join(gitRoot, c))
                            .find(isUsableBash);
                        if (detected_bash_exe) {
                            if (detected_git_exe !== gitExe) {
                                config['git-exe'] = detected_git_exe;
                                saveConfig(targetPath, 'git-exe', detected_git_exe);
                            }
                            break;
                        }
                    }
                }
                if (detected_bash_exe) {
                    maybe_shellPath = detected_bash_exe;
                    config['bash-exe'] = detected_bash_exe;
                    saveConfig(targetPath, 'bash-exe', detected_bash_exe);
                } else {
                    // 3. Ask user — must pick bash.exe from Git\bin
                    const picked = await vscode.window.showOpenDialog({
                        title: 'Git Shortcuts: Select bash.exe (inside Git\\bin)',
                        openLabel: 'Select bash.exe',
                        canSelectMany: false,
                        canSelectFolders: false,
                        filters: { 'bash.exe': ['exe'] },
                        defaultUri: vscode.Uri.file('C:\\Program Files\\Git\\bin'),
                    });
                    const newPath = picked?.[0]?.fsPath;
                    if (!newPath) {
                        vscode.window.showErrorMessage('Git Shortcuts: No executable selected. Aborting.');
                        return;
                    }
                    if (path.basename(newPath).toLowerCase() !== 'bash.exe') {
                        vscode.window.showErrorMessage(`Git Shortcuts: Expected bash.exe but got "${path.basename(newPath)}". Aborting.`);
                        return;
                    }
                    if (isWslBash(newPath)) {
                        vscode.window.showErrorMessage('Git Shortcuts: that bash.exe is the WSL launcher, not Git Bash. Pick the one inside Git\\bin. Aborting.');
                        return;
                    }
                    config['bash-exe'] = newPath;
                    saveConfig(targetPath, 'bash-exe', newPath);
                    maybe_shellPath = newPath;
                }
            }
            const shellPath = maybe_shellPath;
            // Open panel in main window first, then move it to a new window.
            const the_panel_shortcuts = vscode.window.createWebviewPanel(
                'gitShortcuts',
                'Git Shortcuts',
                vscode.ViewColumn.Nine,
                {
                    enableScripts: true,
                    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, '/src/ui_panel')],
                }
            );

            try {
                the_panel_shortcuts.webview.html = getWebviewContent(the_panel_shortcuts.webview, context.extensionUri, config, targetPath);
            } catch (err) {
                logError(targetPath, 'getWebviewContent', err);
                the_panel_shortcuts.webview.html = `<body style="color:red;font-family:sans-serif;padding:1em">
                    <b>Git Shortcuts failed to load.</b><br>
                    Check <code>.extension-always-learn/errors.log</code> for details.
                </body>`;
            }

            await vscode.commands.executeCommand('workbench.action.moveEditorGroupToNewWindow');

            // Give the new window time to open and become the active window.
            await new Promise<void>(resolve => setTimeout(resolve, 500));
            await vscode.commands.executeCommand('workbench.action.toggleWindowAlwaysOnTop');
            // Terminal is created in the now-active new window, beside the panel.
            const terminal = vscode.window.createTerminal({
                name: 'Git Bash',
                shellPath,
                cwd: targetPath,
                location: { viewColumn: vscode.ViewColumn.Beside },
            });
            terminal.show();
            // await vscode.commands.executeCommand('workbench.action.terminal.fontZoomReset');
            //await vscode.commands.executeCommand('workbench.action.terminal.fontZoomOut');
            // await new Promise<void>(resolve => setTimeout(resolve, 500));
            // for (let i = 0; i < 10; i++) {
            //     await vscode.commands.executeCommand("workbench.action.increaseViewWidth");
            // }

            // --- mutual close logic ---
            let disposed = false;
            let onTerminalClose: vscode.Disposable;
            let onFolderChange: vscode.Disposable;

            async function closeAll() {
                if (disposed) { return; }
                disposed = true;
                // await vscode.commands.executeCommand('workbench.action.terminal.fontZoomReset');
                terminal.dispose();
                the_panel_shortcuts.dispose();
                onTerminalClose.dispose();
                onFolderChange.dispose();
                if (the_vscode_diff) {
                    let tab_closed = false;
                    for (const group of vscode.window.tabGroups.all) {
                        if (tab_closed) { break; }
                        for (const tab of group.tabs) {
                            if (tab.input instanceof vscode.TabInputTextDiff) {
                                const input = tab.input as vscode.TabInputTextDiff;
                                if (input.original.fsPath === file_path_main_log || input.modified.fsPath === file_path_temp_log) {
                                    if (await vscode.window.tabGroups.close(tab)) {
                                        tab_closed = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            the_panel_shortcuts.onDidDispose(closeAll);

            onTerminalClose = vscode.window.onDidCloseTerminal(t => {
                if (t === terminal) { closeAll(); }
            });

            onFolderChange = vscode.workspace.onDidChangeWorkspaceFolders(() => {
                if (!vscode.workspace.workspaceFolders?.length) { closeAll(); }
            });

            context.subscriptions.push({ dispose: closeAll });
            // --------------------------

            the_panel_shortcuts.webview.onDidReceiveMessage(async (message: { command: string; branchName?: string; mainBranchName?: string; key?: string; value?: string; text?: string; danger?: boolean }) => {
                try {
                    const b = (message.branchName ?? '').trim();

                    if (message.command === 'saveConfig' && message.key) {
                        saveConfig(targetPath, message.key as keyof ExtConfig, message.value ?? '');
                        return;
                    }

                    if (message.command === 'runGuideCommand') {
                        const text = (message.text ?? '').trim();
                        if (!text || /[\r\n]/.test(text)) { return; }
                        if (message.danger) {
                            const answer = await vscode.window.showWarningMessage(
                                'Run this command? It rewrites history or overwrites the remote.',
                                { modal: true, detail: text },
                                'Run'
                            );
                            if (answer !== 'Run') { return; }
                        }
                        terminal.show();
                        sendText(terminal, text, true);
                        return;
                    }

                    if (message.command === 'reopenLogsDiff') {
                        const mainName = (message.mainBranchName ?? '').trim();
                        // `git log > name` writes where the terminal is (it may have cd'ed into a submodule)
                        const termCwd = terminal.shellIntegration?.cwd?.fsPath
                            ?.replace(/^[\\/]([a-z])(?=[\\/]|$)/i, '$1:');
                        const dir = mainName && b
                            ? [termCwd, targetPath].find((d): d is string =>
                                !!d && fs.existsSync(path.join(d, mainName)) && fs.existsSync(path.join(d, b)))
                            : undefined;
                        if (!dir) {
                            vscode.window.showInformationMessage(`Git Shortcuts: the log files "${mainName}" and "${b}" do not exist.`);
                            return;
                        }
                        file_path_main_log = path.join(dir, mainName);
                        file_path_temp_log = path.join(dir, b);
                        await vscode.commands.executeCommand('vscode.diff',
                            vscode.Uri.file(file_path_main_log), vscode.Uri.file(file_path_temp_log),
                            `${mainName} Log ↔ ${b} Log`,
                            { viewColumn: vscode.ViewColumn.One, preview: false });
                        the_vscode_diff = vscode.window.tabGroups.activeTabGroup.activeTab ?? null;
                        return;
                    }

                    if (message.command === 'remoteRemoveOrigin') {
                        // act on the repo the terminal is in (it may have cd'ed into a submodule)
                        // Git Bash may report its cwd as /c/foo → C:/foo
                        const cwd = (terminal.shellIntegration?.cwd?.fsPath ?? targetPath)
                            .replace(/^[\\/]([a-z])(?=[\\/]|$)/i, '$1:');
                        const repo = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
                        if (!repo) {
                            vscode.window.showErrorMessage(`Git Shortcuts: "${cwd}" is not inside a git repository.`);
                            return;
                        }
                        const originUrl = gitOutput(repo, ['remote', 'get-url', 'origin']);
                        if (!originUrl) {
                            vscode.window.showInformationMessage(`Git Shortcuts: no "origin" remote in "${repo}" — nothing to remove.`);
                            return;
                        }
                        const superproject = gitOutput(repo, ['rev-parse', '--show-superproject-working-tree']);
                        const submodules = gitOutput(repo, ['config', '--file', '.gitmodules', '--get-regexp', '\\.path$'])
                            .split('\n').filter(Boolean).length;
                        const kind = superproject
                            ? `SUBMODULE of ${superproject}`
                            : 'top-level repository' + (submodules
                                ? ` (has ${submodules} submodule${submodules === 1 ? '' : 's'} — their remotes are not touched)`
                                : '');
                        const command = `git -C ${bashQuote(toBashPath(repo))} remote remove origin`;
                        const answer = await vscode.window.showWarningMessage(
                            'Remove the "origin" remote from this repository?',
                            {
                                modal: true,
                                detail: `Repository: ${repo}\nType: ${kind}\norigin: ${originUrl}\n\n${command}`,
                            },
                            'Remove origin'
                        );
                        if (answer !== 'Remove origin') { return; }
                        terminal.show();
                        sendText(terminal, command, true);
                        sendText(terminal, `git -C ${bashQuote(toBashPath(repo))} remote -v`, true);
                        return;
                    }

                    if (message.command === 'branchDelete') {
                        const answer = await vscode.window.showWarningMessage(
                            `Delete branch "${b}"? This cannot be undone.`,
                            { modal: true },
                            'Delete'
                        );
                        if (answer !== 'Delete') { return; }
                        terminal.show();
                        sendText(terminal, `git branch -D ${b}_backup`, true);
                        sendText(terminal, `git branch -m ${b} ${b}_backup`, true);
                        sendText(terminal, `git checkout ${config['main-branch-name'] ?? 'main'}`, true);
                        sendText(terminal, `git branch`, true);
                        return;
                    }

                    if (message.command === 'branchDeleteForReal') {
                        const answer = await vscode.window.showWarningMessage(
                            `Delete branch "${b}"? No backup will be made.`,
                            { modal: true },
                            'Delete'
                        );
                        if (answer !== 'Delete') { return; }
                        terminal.show();
                        sendText(terminal, `git branch -D ${b}`, true);
                        return;
                    }

                    const defs: Record<string, { text: string; run: boolean }> = {
                        status: { text: 'git status', run: true },
                        log: { text: 'git log > main', run: true },
                        branch: { text: 'git branch', run: true },
                        addPng: { text: 'git add *.png', run: true },
                        addSvg: { text: 'git add *.svg', run: true },
                        addJpeg: { text: 'git add *.jpeg', run: true },
                        addWoff2: { text: 'git add *.woff2', run: true },
                        addXaml: { text: 'git add *.xaml', run: true },
                        addCss: { text: 'git add *.css', run: true },
                        addMin: { text: 'git add *.min.*', run: true },
                        resetSoft: { text: 'git reset --soft HEAD^', run: true },
                        resetHardCommit: { text: 'git reset --hard ', run: false },
                        rebaseInteractive: { text: 'git rebase -i HEAD~', run: false },
                        resetHard: { text: 'git reset --hard origin/main', run: false },
                        resetHardPush: { text: 'git push origin main --force', run: false },
                        cherryPick: { text: `git cherry-pick `, run: false },
                        pull: { text: 'git pull', run: true },
                        push: { text: 'git push', run: true },
                        submoduleAdd: { text: 'git submodule add ', run: false },
                        cdSubmodule: { text: '', run: false },
                        submodulePull: { text: `git submodule foreach 'git pull'`, run: true },
                        submodulePush: { text: `git submodule foreach 'git push'`, run: true },
                        cdWorkspace: { text: `cd "${toBashPath(targetPath)}"`, run: true },
                        checkoutNew: { text: `git checkout -b ${b}`, run: true },
                        checkout: { text: `git checkout ${b}`, run: true },
                        logToFile: { text: `git log > ${b}`, run: true },
                        mainLogToFile: { text: `git log > ${b}`, run: true },
                        mainCheckout: { text: `git checkout ${b}`, run: true },
                    };
                    const def = defs[message.command];
                    if (def) {
                        terminal.show();
                        switch (message.command) {
                            case "branchDelete":
                                vscode.window.showErrorMessage('Invalid branchDelete command.');
                                break;
                            case "cherryPick":
                                sendText(terminal, def.text, false);
                                let from_lipboard = '';
                                try {
                                    from_lipboard = `${(await vscode.env.clipboard.readText()) ?? ''}`.trim().match(/[0-9a-f]{7,40}/)?.at(0) ?? '';
                                } catch (error) { }
                                let commit_id = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Cherry-Pick Commit',
                                    prompt: 'Enter the commit ID to cherry-pick:',
                                    value: from_lipboard,
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                if (commit_id.length === 0) { return; }
                                if (commit_id.length > 40) {
                                    commit_id = commit_id.substring(commit_id.length - 40);
                                }
                                if (/*not a valid commit ID */ !/^[0-9a-f]{7,40}$/i.test(commit_id)) {
                                    vscode.window.showErrorMessage('Invalid commit ID.');
                                    return;
                                }
                                sendText(terminal, `${commit_id}`, def.run);
                                break;
                            case 'resetHardCommit': {
                                let rhc_clipboard = '';
                                try {
                                    rhc_clipboard = `${(await vscode.env.clipboard.readText()) ?? ''}`.trim().match(/[0-9a-f]{7,40}/)?.at(0) ?? '';
                                } catch (_) { }
                                let rhc_commit_id = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Hard Reset to Commit',
                                    prompt: 'Enter the commit ID to reset to:',
                                    value: rhc_clipboard,
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                if (rhc_commit_id.length === 0) { return; }
                                if (rhc_commit_id.length > 40) {
                                    rhc_commit_id = rhc_commit_id.substring(rhc_commit_id.length - 40);
                                }
                                if (!/^[0-9a-f]{7,40}$/i.test(rhc_commit_id)) {
                                    vscode.window.showErrorMessage('Invalid commit ID.');
                                    return;
                                }
                                sendText(terminal, `${def.text}${rhc_commit_id}`, def.run);
                                break;
                            }
                            case 'resetHardPush':
                                const branch_name_rhp = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Hard Push',
                                    prompt: 'Enter branch name:',
                                    value: config['main-branch-name'] ?? 'main',
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                sendText(terminal, def.text.replace("main", branch_name_rhp), def.run);
                                break;
                            case 'resetHard':
                                const branch_name_rh = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Hard Push',
                                    prompt: 'Enter branch name:',
                                    value: config['main-branch-name'] ?? 'main',
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                sendText(terminal, def.text.replace("main", branch_name_rh), def.run);
                                break;
                            case 'cdSubmodule': {
                                let submodulePaths: string[] = [];
                                try {
                                    const gitmodulesContent = fs.readFileSync(path.join(targetPath, '.gitmodules'), 'utf8');
                                    submodulePaths = [...gitmodulesContent.matchAll(/^\s*path\s*=\s*(.+)$/gm)].map(m => m[1].trim());
                                } catch (err) {
                                    logError(targetPath, 'cdSubmodule', err);
                                }
                                if (submodulePaths.length === 0) {
                                    vscode.window.showErrorMessage('Git Shortcuts: No submodules found in .gitmodules.');
                                    return;
                                }
                                let chosenSubPath = submodulePaths[0];
                                if (submodulePaths.length > 1) {
                                    const picked = await vscode.window.showQuickPick(submodulePaths, {
                                        title: 'Git Shortcuts: Select Submodule',
                                        placeHolder: 'Choose a submodule to cd into',
                                        ignoreFocusOut: true,
                                    });
                                    if (!picked) { return; }
                                    chosenSubPath = picked;
                                }
                                sendText(terminal, `cd "${toBashPath(path.join(targetPath, chosenSubPath))}"`, true);
                                break;
                            }
                            case 'submoduleAdd': {
                                const repoUrl = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Add Submodule',
                                    prompt: 'Enter the repository URL:',
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                if (!repoUrl) { return; }
                                const subPath = (await vscode.window.showInputBox({
                                    title: 'Git Shortcuts: Add Submodule',
                                    prompt: 'Enter the local path/FolderName for the submodule:',
                                    ignoreFocusOut: true,
                                }) ?? '').trim();
                                if (!subPath) { return; }
                                sendText(terminal, `git submodule add ${repoUrl} ${subPath}`, true);
                                break;
                            }
                            default:
                                sendText(terminal, def.text, def.run);
                                break;

                        }
                    }
                } catch (err) {
                    logError(targetPath, `webview message: ${message.command}`, err);
                }
            });

        } catch (err) {
            logError(targetPath, 'openGitBash', err);
            vscode.window.showErrorMessage(`Git Shortcuts error — see .extension-always-learn/errors.log`);
        }
    });

    vscode.commands.registerCommand('gitextensionwrap.runPs1InTerminal', (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targets = (uris && uris.length > 0 ? uris : [uri ?? vscode.window.activeTextEditor?.document.uri])
            .filter((u): u is vscode.Uri => !!u && /\.(ps1|bat|py)$/i.test(u.fsPath));
        if (targets.length === 0) {
            vscode.window.showErrorMessage('Git Shortcuts: no .ps1, .bat or .py file selected.');
            return;
        }

        const terminal = getPowerShellTerminal(path.dirname(targets[0].fsPath));
        terminal.show();
        for (const t of targets) {
            // .py → run with the `python` on PATH; .ps1/.bat → run directly
            const runner = /\.py$/i.test(t.fsPath) ? 'python ' : '';
            sendText(terminal, `Set-Location -LiteralPath ${psQuote(path.dirname(t.fsPath))}; & ${runner}${psQuote(t.fsPath)}`, true);
        }
    });

    // scm/title passes the SourceControl (with rootUri) of the repo whose title bar was clicked
    vscode.commands.registerCommand('gitextensionwrap.undoLastCommit', async (sc?: { rootUri?: vscode.Uri }) => {
        const start = sc?.rootUri?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!start) {
            vscode.window.showErrorMessage('Git Shortcuts: no repository to act on.');
            return;
        }
        const repo = gitOutput(start, ['rev-parse', '--show-toplevel']);
        if (!repo) {
            vscode.window.showErrorMessage(`Git Shortcuts: "${start}" is not inside a git repository.`);
            return;
        }
        if (!gitOutput(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^'])) {
            vscode.window.showErrorMessage('Git Shortcuts: HEAD has no parent commit — nothing to undo.');
            return;
        }
        const last = gitOutput(repo, ['log', '-1', '--format=%h %s']);
        const answer = await vscode.window.showWarningMessage(
            'Undo the last commit? Its changes stay staged.',
            { modal: true, detail: `Repository: ${repo}\nCommit: ${last}\n\ngit reset --soft HEAD^` },
            'Undo commit'
        );
        if (answer !== 'Undo commit') { return; }
        try {
            execFileSync('git', ['reset', '--soft', 'HEAD^'], {
                cwd: repo, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
            });
            vscode.window.showInformationMessage(`Git Shortcuts: undid "${last}" — changes are staged.`);
        } catch (err) {
            const msg = (err as { stderr?: string }).stderr?.trim() || String(err);
            vscode.window.showErrorMessage(`Git Shortcuts: git reset failed — ${msg}`);
        }
    });

    // context.subscriptions.push(helloDisposable, gitBashDisposable);
}

// ── PowerShell runner ─────────────────────────────────────────────────────────

const PS_TERMINAL_NAME = 'PowerShell Scripts';

function psQuote(s: string): string {
    return `'${s.replace(/'/g, "''")}'`;
}

function getPowerShellTerminal(cwd: string): vscode.Terminal {
    const existing = vscode.window.terminals.find(t => t.name === PS_TERMINAL_NAME && t.exitStatus === undefined);
    if (existing) { return existing; }

    const shellPath = findExecutableInPath('pwsh')
        ?? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
    return vscode.window.createTerminal({ name: PS_TERMINAL_NAME, shellPath, cwd });
}


// ── webview HTML ──────────────────────────────────────────────────────────────

function getNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) { text += chars.charAt(Math.floor(Math.random() * chars.length)); }
    return text;
}

function loadAllLocaleData(extensionUri: vscode.Uri): Record<string, Record<string, string>> {
    const result: Record<string, Record<string, string>> = {};
    for (const lang of ['en', 'it', 'de']) {
        try {
            const src = fs.readFileSync(
                path.join(extensionUri.fsPath, 'src', 'ui_panel', 'locale', 'data', `${lang}.js`), 'utf8'
            );
            result[lang] = JSON.parse(src.replace(/^export\s+const\s+data\s*=\s*/, '').replace(/;\s*$/, '').trim());
        } catch {
            result[lang] = {};
        }
    }
    return result;
}

/** stdout of a git command run in `cwd`, or '' if it fails (not a repo, no remote, git missing…). */
function gitOutput(cwd: string, args: string[]): string {
    try {
        return execFileSync('git', args, {
            cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch {
        return '';
    }
}

function escapeHtmlAttr(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri, config: ExtConfig, workspacePath: string): string {
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, '/src/ui_panel', 'panel.css'));
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, '/src/ui_panel', 'panel.js'));
    const localeUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, '/src/ui_panel', 'locale', 'locale.js'));
    const htmlPath = path.join(extensionUri.fsPath, '/src/ui_panel', 'panel.html');

    const nonce = getNonce();
    const language = config['language'] ?? 'en';
    const localesJson = JSON.stringify(loadAllLocaleData(extensionUri))
        .replace(/<\/script>/gi, '<\\/script>');
    const localeDataScript = `<script nonce="${nonce}">window.__LOCALES__=${localesJson};window.__LOCALE_LANG__='${language}';</script>`;
    const extensionVersion = JSON.parse(fs.readFileSync(path.join(extensionUri.fsPath, 'package.json'), 'utf8')).version ?? 'unknown';
    const extensionVersionScript = `<script nonce="${nonce}">window.__EXTENSION_VERSION__='${extensionVersion.replace(/'/g, "\\'")}';</script>`;

    const tokens: Record<string, string> = {
        '{{cssUri}}': cssUri.toString(),
        '{{jsUri}}': jsUri.toString(),
        '{{localeUri}}': localeUri.toString(),
        '{{cspSource}}': webview.cspSource,
        '{{nonce}}': nonce,
        '{{mainBranchName}}': config['main-branch-name'],
        '{{localBranchName}}': config['local-branch-name'],
        '{{localeDataScript}}': localeDataScript,
        '{{extensionVersionScript}}': extensionVersionScript,
        '{{submoduleForeachHidden}}': fs.existsSync(path.join(workspacePath, '.gitmodules')) ? '' : 'hidden',
        '{{originUrl}}': escapeHtmlAttr(gitOutput(workspacePath, ['remote', 'get-url', 'origin'])),
        '{{repoRoot}}': escapeHtmlAttr(gitOutput(workspacePath, ['rev-parse', '--show-toplevel']) || workspacePath),
    };

    return fs.readFileSync(htmlPath, 'utf8')
        .replace(/\{\{[^}]+\}\}/g, (match) => tokens[match] ?? match);
}

export function deactivate() { }
