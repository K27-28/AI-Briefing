# 团队 GitHub 协作与代码提交规范

> 为保持团队仓库整洁、避免代码被误覆盖，请所有成员遵守以下规范。

## 一、核心原则

**不要直接把代码 push 到主仓库的 `main`（或 `master`）分支。** 所有改动统一通过 Pull Request（PR）提交，由仓库维护者审核后合并。

---

## 二、可直接转发到群里的通知

> 各位，为了保持团队仓库整洁、避免代码被误覆盖，请大家**不要直接把代码 push 到主仓库的 `main`（或 `master`）分支**。所有改动统一走以下流程：
>
> 1. **没有仓库写权限的成员**：先 Fork 仓库到自己的 GitHub 账号下，在 fork 里新建分支修改，再向团队仓库提交 Pull Request（PR）。
> 2. **有仓库写权限的成员**：也不要直接推主分支，请新建自己的功能分支（如 `feat/你的名字-功能`），推送后提交 PR。
> 3. **只是发现 Bug 或有功能建议**：直接开 Issue 说明即可，不需要改代码。
> 4. **PR 提交前**：先同步最新主分支，解决冲突；确认改动范围清晰、说明写清楚，等待至少一名成员 Review 后再合并。
> 5. **禁止**：直接 push 到 `main`、强制 push（`--force`）、提交密钥/密码/个人配置文件等敏感信息。
>
> 详细步骤见下方，有不清楚的随时问我。

---

## 三、团队成员操作步骤

### 方式一：Fork + PR（无写权限 / 外部成员）

```bash
# 1. 在 GitHub 页面点击 Fork
# 2. 克隆自己的 fork
git clone https://github.com/<你的用户名>/<仓库名>.git
cd <仓库名>

# 3. 关联主仓库并保持同步
git remote add upstream https://github.com/<团队>/<仓库名>.git
git fetch upstream
git checkout -b feat/你的名字-功能名 upstream/main

# 4. 修改后提交
git add .
git commit -m "feat: 简要说明改动"
git push origin feat/你的名字-功能名

# 5. 到 GitHub 上该分支页面点击 "Compare & pull request" 提交 PR
```

### 方式二：功能分支 + PR（有写权限的团队成员）

```bash
git clone https://github.com/<团队>/<仓库名>.git
cd <仓库名>
git checkout -b feat/你的名字-功能名
# 修改代码
git add . && git commit -m "feat: 简要说明改动"
git push -u origin feat/你的名字-功能名
# 然后在 GitHub 发起 PR，不要直接合并到 main
```

### Issue 模板（报 Bug / 提需求）

- 标题：`[Bug] 简要描述` 或 `[Feature] 简要描述`
- 内容：发生了什么、复现步骤、期望结果、环境信息（如有截图更好）

---

## 四、仓库管理员建议同步做的保护设置

光靠口头约定不够，建议在 GitHub 仓库里加上强制保护：

1. **Settings → Branches → Add branch protection rule**，保护 `main`：
   - 勾选 **Require a pull request before merging**
   - 建议勾选 **Require approvals**（至少 1 人）
   - 勾选 **Do not allow bypassing the above settings**（如团队允许）
   - 可勾选 **Require status checks to pass**（接入 CI 后）
2. 关闭主分支的直接推送权限；新成员默认只给 Read，或通过 Fork 流程参与。
3. 在仓库根目录放一份 `CONTRIBUTING.md`，把上面流程写进去方便新人查看。

---

## 五、常见问题

**Q：PR 和 Issue 有什么区别？**
A：PR 是"直接提交可合并的改动"；Issue 是"提出问题和需求"。常常先开 Issue 讨论，再提 PR 实现。

**Q：有写权限就能直接推主分支吗？**
A：不应直接推。很多仓库对 `main` 启用了分支保护，即使有写权限也必须通过 PR 并经审核/CI 检查后合并。

**Q：私有仓库怎么办？**
A：没有权限连查看和 Fork 都不行，需要仓库拥有者先授权。
