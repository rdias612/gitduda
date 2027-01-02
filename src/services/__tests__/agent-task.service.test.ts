import { expect } from '@open-wc/testing'
import { AGENT_CLIS, agentCommandLine, branchNameProblem, buildTaskPrompt, defaultWorktreePath, shellKind, slugify, suggestBranchName } from '../agent-task.service.ts'

const claude = AGENT_CLIS.find(a => a.id === 'claude')!
const codex = AGENT_CLIS.find(a => a.id === 'codex')!
const gemini = AGENT_CLIS.find(a => a.id === 'gemini')!
const copilot = AGENT_CLIS.find(a => a.id === 'copilot')!
const aider = AGENT_CLIS.find(a => a.id === 'aider')!
const opencode = AGENT_CLIS.find(a => a.id === 'opencode')!

describe('agent-task.service', () => {
  it('classifies native-hooks and wrapper agents', () => {
    expect(claude.hookMode).to.equal('native-hooks')
    expect(gemini.hookMode).to.equal('native-hooks')
    expect(copilot.hookMode).to.equal('native-hooks')
    expect(codex.hookMode).to.equal('wrapper')
    expect(aider.hookMode).to.equal('wrapper')
    expect(opencode.hookMode).to.equal('wrapper')
  })

  it('detects the shell kind from the program path', () => {
    expect(shellKind('/bin/zsh')).to.equal('posix')
    expect(shellKind('/usr/bin/fish')).to.equal('posix')
    expect(shellKind('C:\\Windows\\System32\\cmd.exe')).to.equal('cmd')
    expect(shellKind('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).to.equal('powershell')
    expect(shellKind('powershell.exe')).to.equal('powershell')
    expect(shellKind(null)).to.equal('posix')
  })

  it('references the prompt variable instead of embedding the prompt', () => {
    expect(agentCommandLine(claude, 'posix')).to.equal('claude "$GITDUDA_TASK_PROMPT"')
    expect(agentCommandLine(claude, 'cmd')).to.equal('claude "%GITDUDA_TASK_PROMPT%"')
    expect(agentCommandLine(claude, 'powershell')).to.equal('claude $env:GITDUDA_TASK_PROMPT')
    expect(agentCommandLine(gemini, 'posix')).to.equal('gemini -i "$GITDUDA_TASK_PROMPT"')
  })

  it('keeps native-hooks agents direct even when wrapper options are passed', () => {
    const wrapper = { exePath: '/opt/gitduda/gitduda', sessionId: 'sess123', repoPath: '/tmp/worktree' }
    expect(agentCommandLine(claude, 'posix', wrapper)).to.equal('claude "$GITDUDA_TASK_PROMPT"')
    expect(agentCommandLine(gemini, 'cmd', wrapper)).to.equal('gemini -i "%GITDUDA_TASK_PROMPT%"')
    expect(agentCommandLine(copilot, 'powershell', wrapper)).to.equal('copilot -i $env:GITDUDA_TASK_PROMPT')
  })

  it('chains agent-hook before and after for wrapper agents across posix, cmd and powershell', () => {
    const posixWrapper = { exePath: '/opt/gitduda/gitduda', sessionId: 'sess123', repoPath: '/tmp/my repo' }
    expect(agentCommandLine(codex, 'posix', posixWrapper)).to.equal(
      '"/opt/gitduda/gitduda" agent-hook before --agent "Codex CLI" --session "sess123" --repo "/tmp/my repo" ; codex "$GITDUDA_TASK_PROMPT" ; "/opt/gitduda/gitduda" agent-hook after --agent "Codex CLI" --session "sess123" --repo "/tmp/my repo"',
    )

    const winWrapper = { exePath: 'C:\\Program Files\\Gitduda\\gitduda.exe', sessionId: 'sess456', repoPath: 'C:\\code\\app.worktrees\\fix' }
    expect(agentCommandLine(aider, 'cmd', winWrapper)).to.equal(
      '"C:\\Program Files\\Gitduda\\gitduda.exe" agent-hook before --agent "Aider" --session "sess456" --repo "C:\\code\\app.worktrees\\fix" & aider --message "%GITDUDA_TASK_PROMPT%" & "C:\\Program Files\\Gitduda\\gitduda.exe" agent-hook after --agent "Aider" --session "sess456" --repo "C:\\code\\app.worktrees\\fix"',
    )

    expect(agentCommandLine(opencode, 'powershell', winWrapper)).to.equal(
      '& "C:\\Program Files\\Gitduda\\gitduda.exe" agent-hook before --agent "opencode" --session "sess456" --repo "C:\\code\\app.worktrees\\fix" ; opencode $env:GITDUDA_TASK_PROMPT ; & "C:\\Program Files\\Gitduda\\gitduda.exe" agent-hook after --agent "opencode" --session "sess456" --repo "C:\\code\\app.worktrees\\fix"',
    )
  })

  it('falls back to direct execution for wrapper agents when wrapper options are omitted', () => {
    expect(agentCommandLine(codex, 'posix')).to.equal('codex "$GITDUDA_TASK_PROMPT"')
    expect(agentCommandLine(aider, 'posix', { exePath: '   ', sessionId: 's', repoPath: '/tmp/r' })).to.equal('aider --message "$GITDUDA_TASK_PROMPT"')
  })

  it('puts the issue at the top of the prompt', () => {
    expect(buildTaskPrompt('  Fix login  ', '')).to.equal('Fix login')
    expect(buildTaskPrompt('Fix login', 'PROJ-12')).to.equal('Issue: PROJ-12\n\nFix login')
  })

  it('slugifies text safely', () => {
    expect(slugify('Fix the Login Bug!!')).to.equal('fix-the-login-bug')
    expect(slugify('Café naïve résumé')).to.equal('cafe-naive-resume')
    expect(slugify('$$$')).to.equal('task')
    expect(slugify('a'.repeat(100)).length).to.be.at.most(40)
  })

  it('suggests agent/ branch names from the issue and task', () => {
    expect(suggestBranchName('Fix the login bug', '')).to.equal('agent/fix-the-login-bug')
    expect(suggestBranchName('Fix the login bug', 'PROJ-123')).to.equal('agent/proj-123-fix-the-login-bug')
    expect(suggestBranchName('Fix it', 'https://github.com/o/r/issues/42')).to.equal('agent/42-fix-it')
    expect(branchNameProblem(suggestBranchName('x'.repeat(200), 'y'.repeat(200)))).to.be.null
  })

  it('validates branch names like git does', () => {
    expect(branchNameProblem('agent/fix-login')).to.be.null
    expect(branchNameProblem('')).to.contain('Enter')
    expect(branchNameProblem('has space')).to.not.be.null
    expect(branchNameProblem('a..b')).to.not.be.null
    expect(branchNameProblem('-flag')).to.not.be.null
    expect(branchNameProblem('x.lock')).to.not.be.null
    expect(branchNameProblem('a/.hidden')).to.not.be.null
    expect(branchNameProblem('a@{b')).to.not.be.null
  })

  it('places worktrees next to the repository', () => {
    expect(defaultWorktreePath('/home/u/code/app', 'agent/fix-login')).to.equal('/home/u/code/app.worktrees/fix-login')
    expect(defaultWorktreePath('/home/u/code/app/', 'agent/x')).to.equal('/home/u/code/app.worktrees/x')
    expect(defaultWorktreePath('C:\\code\\app', 'agent/fix')).to.equal('C:\\code\\app.worktrees\\fix')
  })
})
