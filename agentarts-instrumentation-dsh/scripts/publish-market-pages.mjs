#!/usr/bin/env node
// 把当前 market/index.json 与 icon.svg 同步到 gh-pages 分支，供 GitHub Pages 托管。
//
// 用法（在包目录下执行）：
//   node scripts/publish-market-pages.mjs          # 同步并推送
//   node scripts/publish-market-pages.mjs --dry-run
//
// 页面地址：https://<owner>.github.io/<repo>/market/index.json
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = path.resolve(PKG_DIR, "..")
const dryRun = process.argv.slice(2).includes("--dry-run")

const INDEX = path.join(PKG_DIR, "market", "index.json")
const ICON = path.join(PKG_DIR, "icon.svg")

if (!fs.existsSync(INDEX) || !fs.existsSync(ICON)) {
  console.error("✗ 缺少 market/index.json 或 icon.svg")
  process.exit(1)
}

const version = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8")).version
const worktree = path.join(os.tmpdir(), `dsh-market-pages-${process.pid}`)

function git(args, opts = {}) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", ...opts })
}

try {
  try {
    git(["worktree", "remove", "--force", worktree], { stdio: "ignore" })
  } catch {
    // worktree 不存在时忽略
  }
  git(["worktree", "prune"], { stdio: "ignore" })

  // 用 gh-pages 分支建立独立 worktree（本地无该分支时从远端取）
  try {
    git(["rev-parse", "--verify", "gh-pages"], { stdio: "ignore" })
  } catch {
    git(["fetch", "origin", "gh-pages:gh-pages"], { stdio: "ignore" })
  }
  git(["worktree", "add", worktree, "gh-pages"], { stdio: "ignore" })

  fs.mkdirSync(path.join(worktree, "market"), { recursive: true })
  fs.copyFileSync(INDEX, path.join(worktree, "market", "index.json"))
  fs.copyFileSync(ICON, path.join(worktree, "icon.svg"))

  const status = execFileSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8" }).trim()
  if (!status) {
    console.log("✓ 市场索引无变化，跳过推送")
  } else if (dryRun) {
    console.log("dry-run：将更新以下文件\n" + status)
  } else {
    execFileSync("git", ["add", "-A"], { cwd: worktree, stdio: "inherit" })
    execFileSync(
      "git",
      ["-c", "user.name=release-bot", "-c", "user.email=release-bot@users.noreply.github.com", "commit", "-m", `chore: 市场索引更新至 ${version}`, "--no-verify"],
      { cwd: worktree, stdio: "inherit" }
    )
    execFileSync("git", ["push", "origin", "HEAD:gh-pages"], { cwd: worktree, stdio: "inherit" })
    console.log(`✓ 已推送 gh-pages（${version}）`)
  }
} finally {
  try {
    git(["worktree", "remove", "--force", worktree], { stdio: "ignore" })
  } catch {
    // 忽略清理失败
  }
}

const remote = git(["config", "--get", "remote.origin.url"]).trim()
const m = remote.match(/github\.com[:/]([^/]+)\/([^/.]+)/)
if (m) {
  const [, owner, repo] = m
  console.log(`  索引地址: https://${owner}.github.io/${repo}/market/index.json`)
}
