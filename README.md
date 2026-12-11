# OpenCode CodeGraph AutoInit

OpenCode V2のServer Plugin。Location初期化時、Git WorktreeのルートでCodeGraphが未作成の場合のみ初回インデックスを構築する。LLMは使わない。

## 利用条件

- OpenCode v2.4.2のPromise Plugin APIを対象とする（実機互換性は未検証）。
- Linux/macOS、Git、PATH上にインストール済みのCodeGraph。CLIに `init --yes --local-only` と `status --json` が必要。
- CodeGraphの参照実装: [b9f685d](https://github.com/colbymchenry/codegraph/tree/b9f685d847ade7dfa885d7c1c3d1e9c6c5ebd3d0)（1.6.7のソース）。他バージョンの動作は保証しない。

## 開発中の利用

```bash
bun install --frozen-lockfile
bun run verify
```

ビルド後、OpenCodeのグローバル設定 `opencode.json` の既存pluginsに、このリポジトリの絶対パスを追加する。

```json
{
  "plugins": ["/absolute/path/to/opencode-codegraph-autoinit"]
}
```

GitHub Packagesへの公開後は `@yohi/opencode-codegraph-autoinit@0.1.0` を登録する予定（現時点では未公開）。既存のプラグイン設定を置き換えないこと。CodeGraph MCPの設定・導入は別途行う。

## 動作

1. OpenCodeの `ctx.location.project.directory` と `ctx.location.directory` を使用し、Gitの実際のWorktreeルートと一致することを確認。
2. Worktree固有のGitメタデータ内に `opencode-codegraph-autoinit.lock` ディレクトリを原子的に作成。
3. ロック保持中に `lstat` で既存の `.codegraph` を確認する。存在すればCodeGraph CLIを一切実行せず終了。Git indexの `.codegraph` 自体・配下の管理対象（作業ツリーから削除済みのものを含む）およびステージ済み削除も確認する。対象あり、状態確認不能なら初期化しない。CLI能力確認後、初期化直前にも両方を再確認する。
4. 安全な未作成時だけ `CODEGRAPH_TELEMETRY=0 codegraph init --yes --local-only <root>` を非対話で実行。自分のinitが正常終了した直後に限り `status --json` で同一root・indexPath・completeを確認する。
5. 子プロセス終了後にロックを解除する。OpenCodeの起動を待たせない。プラグインのアンロード時は未開始の処理を停止し、実行中のCLIは終了までロックを保持する。

## 安全性と制限

- Git管理外、ホーム、ファイルシステムルート、Linuxの /mnt/<drive>、Windows、CODEGRAPH_DIR指定、CODEGRAPH_NO_WATCH=1は対象外。
- CodeGraphがwatch無効時にGit Hookを追加する仕様を踏まえ、該当環境をスキップ。プラグイン自身はGit Hook、MCP設定、追跡対象ファイルを書き換えない。
- `--local-only` は新規インデックスをGit管理外とするCLI機能。既存インデックスへの適用や自動修復・再インデックスは行わない。
- 既存データの存在確認はDBの健全性・完全性の保証ではない。通常ファイル、シンボリックリンク、空ディレクトリ、DB欠落・状態不明でも自動修復しない。既存データへの `status` はUpstreamが `.gitignore` を書き換え得るため禁止する。
- Git確認コマンドが失敗・タイムアウト・出力上限超過した場合は安全側で終了する。Git indexや作業ツリーを変更しない。
- OpenCode・実CodeGraph CLI・MCPの実機統合は未検証。
- ロックはこのプラグインのプロセス間で有効。手動のCodeGraph CLIなど第三者の書き込みを排他できないため、初回初期化と手動initを並行させない。
- 強制終了でロックが残る場合は、実行中の初期化がないことを人が確認した後、`git rev-parse --absolute-git-dir` が返すディレクトリ内の空ロックを `rmdir` で削除する。自動回収しない。
- 子プロセスに初期化タイムアウトを設けない。大規模リポジトリでは時間がかかる。初期化中のMCP利用可否・再接続は実機未確認。プラグインはMCPを操作しない。
- `opencode serve` のプロセス起動そのものではなくLocation初期化時に実行される。
- 初回インデックス構築に失敗した場合、OpenCodeの利用を阻害しない。警告はstderrに出力される。
- ランタイム依存パッケージなし（開発時のみTypeScriptとNode型定義を使用）。v2.4.2のPlugin.defineがidentity関数で、ホストがdefault exportのidとsetupを構造的に検証することを[ソース](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/plugin/module.ts)で確認したため、SDKをバンドルしない。

## CI / 配布

共通CI（yohi/.githubの固定SHA）で型検査、Bunテスト、ビルド、生成されたエントリのimport、npm pack dry-runを行う。配布先はGitHub Packagesを予定。リリース・公開ワークフローはこのPRでは起動しない。
