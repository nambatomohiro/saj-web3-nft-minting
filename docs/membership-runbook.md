# SAJ 会員証NFT 運営ランブック

## 準備と配備先

| 配備 | チェーンID | 記録 | 用途 |
| --- | --- | --- | --- |
| Base Sepolia | 84532 | `deployments/membership-practice.json` | 体験セミナー・練習用受付 |
| Base Sepolia | 84532 | `deployments/membership-practice-rehearsal.json` | リハーサル環境の体験セミナー・練習用受付 |
| Base Sepolia | 84532 | `deployments/membership-official-rehearsal.json` | 正式発行から失効までのリハーサル |
| Base | 8453 | `deployments/membership-official.json` | 正式会員証・正式受付・会員限定ページ |

本番とリハーサルはそれぞれの公開HTTPSオリジン、永続DB、配備記録を使います。`MEMBERSHIP_REHEARSAL=1` の環境では正式モードも Base Sepolia に固定されます。正式稼働では本番の配備記録とRPCを設定します。 [Baseのネットワーク情報](https://docs.base.org/get-started/connect-to-base)

- 運営・参加者は Bash、Node.js 24 LTSとnpmを用意し、教材内で `npm ci` を実行します。PC拡張版とスマホ版のMetaMaskを用意します。旧教材も使う場合は、Docker Composeが動く状態で `docker compose pull` を実行します。
- 運営はセミナー前に、発行に使う参加者ウォレットへネットワークごとのガス代を配布します。体験・リハーサルには Base Sepolia のテストETHを使います。管理ウォレットには失効・取り消し用のガス代も用意します。
- 発行許可の署名鍵と、コントラクトを管理するウォレットを分けます。管理ウォレットの操作は、運営画面からMetaMaskで承認します。配備専用の鍵と管理ウォレットの秘密鍵は運営サービスへ渡さず、発行許可の署名鍵はサービスの秘密情報として管理します。
- `MEMBERSHIP_PUBLIC_URL` はHTTPSのオリジンだけを指定します。HTTPSのリバースプロキシからサービスのHTTPポートへ転送します。発行されたNFTの参照先を保つため、配備後も同じオリジンでPNGとJSONを提供します。

### コントラクトを配備する

配備端末に `MEMBERSHIP_PUBLIC_URL`、`MEMBERSHIP_DEPLOYER_PRIVATE_KEY`、該当する `BASE_SEPOLIA_RPC_URL` または `BASE_RPC_URL` を設定します。環境変数を用意してから実行し、各 `--owner` と `--signer` に対応する公開アドレスを指定します。

```bash
MEMBERSHIP_REHEARSAL=1 npm run membership:deploy -- --network baseSepolia --mode practice --owner "$PRACTICE_OWNER" --signer "$PRACTICE_SIGNER"
MEMBERSHIP_REHEARSAL=1 npm run membership:deploy -- --network baseSepolia --mode official --owner "$REHEARSAL_OWNER" --signer "$REHEARSAL_SIGNER"
```

正式稼働の環境では、本番オリジンのメタデータを参照する体験用と正式用を配備します。`MEMBERSHIP_PUBLIC_URL` と配備先ごとの運営ウォレットを確認して実行します。

```bash
MEMBERSHIP_REHEARSAL=0 npm run membership:deploy -- --network baseSepolia --mode practice --owner "$PRACTICE_OWNER" --signer "$PRACTICE_SIGNER"
MEMBERSHIP_REHEARSAL=0 npm run membership:deploy -- --network base --mode official --owner "$OFFICIAL_OWNER" --signer "$OFFICIAL_SIGNER"
```

配備タスクが出力したチェーンIDとコントラクトアドレスを記録します。サービス環境に対応する `deployments/membership-*.json` を配置し、各コントラクトの `owner`、`authorizationSigner`、`official`、`metadataURI` を確認します。配備記録がある場合、同名の記録を上書きせずに終了します。

### 運営サービスを起動する

例の設定ファイルは、旧教材のComposeが読み込む `.env` と作業ツリーの外に保管します。各スタッフ用のログインコードには、別々の32文字以上のランダム値を使い、担当者に配布します。

```dotenv
MEMBERSHIP_PUBLIC_URL=https://seminar.example.org
MEMBERSHIP_HOST=127.0.0.1
MEMBERSHIP_PORT=8787
MEMBERSHIP_DB=/var/lib/saj/membership.sqlite
MEMBERSHIP_REHEARSAL=1
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
BASE_RPC_URL=
MEMBERSHIP_PRACTICE_SIGNER_KEY=
MEMBERSHIP_OFFICIAL_SIGNER_KEY=
MEMBERSHIP_ADMIN_SECRET=
MEMBERSHIP_RECEPTION_SECRET=
```

```bash
node --env-file=/secure/path/membership.env membership/server.js
```

環境変数を実行環境で管理している場合は `npm run membership:serve` で起動します。本番では `MEMBERSHIP_REHEARSAL=0` を設定し、Base用の `BASE_RPC_URL` に運営向けのRPCを指定します。起動時に両方のRPCのチェーンID、配備アドレスのコード、モード、署名者、メタデータURLを照合します。

匿名の端末から体験用と正式用の両方を取得します。JSONの `image` が公開HTTPSのPNGを指し、HTTPステータスが `200`、Content-Typeがそれぞれ `application/json`、`image/png` になることを確認します。

```bash
for mode in practice official; do
  curl -fsS -i "$MEMBERSHIP_PUBLIC_URL/assets/nft/$mode.json"
  curl -fsS -I "$MEMBERSHIP_PUBLIC_URL/assets/nft/$mode.png"
done
```

## セミナーと招待

1. `/admin` に運営用のログインコードで入ります。体験セミナーでは共通QRと個別招待を選べます。共通QRは定員と時間を設定し、表示されたQRと招待URLを保存します。定員は発行予約で確保します。期限切れの予約は、未発行と確定できた場合に空き枠へ戻ります。
2. 正式会員証では会員名簿を取り込み、個別招待のセミナーを作成します。既存名簿からUTF-8のCSVに会員IDと在籍状態を転記し、氏名や住所などの列は省きます。CSVは記載行を更新します。退会者は `false` の行を取り込みます。
3. 正式用の個別招待には会員IDと本人確認済みのウォレットアドレスを入力します。会員ごとに有効な招待を1件作成できます。体験用の個別招待は、アドレスを指定するか、最初に署名したウォレットに紐づけます。招待URLは作成時に保存し、個別招待は該当者にだけ届けます。
4. 参加者は `npm run seminar` または `npm run mint:member` をBashで実行します。招待画面の連携コードは5分間有効です。CLIに表示される再開コードは24時間有効なので、発行を確認するまで手元に控えます。ウォレットで画像が見えない場合はネットワークを選び直し、NFTタブのインポートでアドレスとトークンIDを入力します。 [MetaMaskのNFT表示・インポート手順](https://support.metamask.com/manage-crypto/nfts/nft-tokens-in-your-metamask-wallet/)

```csv
member_id,active
SAJ-001,true
SAJ-002,false
```

## 受付・会員限定ページ

- 受付担当は `/reception` に専用のログインコードで入り、練習用か正式受付かを選択して来場者ごとにQRを発行します。来場者は署名ページをMetaMaskのPC拡張版が有効なブラウザー、またはスマホ版MetaMask内ブラウザーで開きます。来場者の署名結果はQRを発行した受付セッションに返ります。
- `/verify` で正式会員証のウォレットに署名すると `/member` を開けます。会員限定ページを開くたびに、サーバーが設定した公式コントラクトを照会します。「有効な会員証を確認できません」と「チェーンを照会できません」は別の結果です。
- 初版のウォレット署名は個人管理のEthereumアカウント（EOA）に対応します。運営画面の管理トランザクションは配備時に設定した管理ウォレットで承認します。

## 取り消し・失効・再発行

1. 退会では名簿の `active` を `false` に更新します。紛失や変更では該当の個別招待を無効化します。名簿の退会更新も発行済みの招待を無効化します。
2. 招待の「オンチェーンの状態を確認」を開きます。未使用の許可がある場合は `cancelAuthorization` を、発行済みの旧証がある場合は `revoke` を管理ウォレットで承認します。取り消しより発行が先に処理された場合は「状態を再確認」で旧証を特定し、失効します。
3. 「状態を再確認」で確定ブロック上の取り消し・失効を確認します。名簿に在籍中の会員には、本人確認済みの新ウォレットで別の個別招待を作成します。退会者の正式受付・会員限定アクセスはオンチェーンの失効後に無効になります。

## SQLiteのバックアップと復元

`MEMBERSHIP_DB` を永続ボリュームに置き、運営サービスの実行ユーザーだけにアクセスを許可します。既定値は `deployments/membership.sqlite` で、リハーサルは `deployments/membership-rehearsal.sqlite` です。SQLiteの `.backup` を使うと、WALを含めた一貫したバックアップを取得できます。

ログイン、署名チャレンジ、CLI連携は期限後に順次削除されます。受付の結果は担当者のログインセッション終了まで照会できます。会員名簿、招待、発行予約は失効・再発行と定員確認に使用します。

```bash
sqlite3 "$MEMBERSHIP_DB" '.backup /secure/backups/saj-membership.sqlite'
sqlite3 /secure/backups/saj-membership.sqlite 'PRAGMA integrity_check;'
```

1. 復元中は発行サービスを停止します。整合性検査で `ok` を確認したファイルを新しいDBパスへコピーし、`MEMBERSHIP_DB` に設定します。
2. 復元時点までの発行予約をすべて復旧できたか確認します。バックアップ後に署名した未送信の許可は、発行イベントから特定できません。予約の欠落を否定できない場合は、管理ウォレットで影響するコントラクトの `setAuthorizationSigner` を実行し、旧署名鍵の許可が無効になるまで確定を待ちます。運営サービスの発行署名鍵も更新します。
3. 復元後に判明した古い招待を無効化し、発行イベント、名簿とウォレットの本人確認記録、残り定員を照合します。発行済みの証と会員の対応、または定員を確認できないセミナーは、解決まで発行を停止します。完全な台帳の復旧または旧許可の無効化と照合を終えてから、新しい招待を発行します。

## 受け入れ記録

### ローカルで確認した項目

- `npm test` でERC-721、ERC-5192、EIP-712、既存Amoy教材、POL配布・回収を検証しました。
- `npm run test:membership` でSQLiteの予約と名簿、CLIとブラウザー連携、SIWE、受付セッション、失効後とRPC不通時の判定、旧教材のCompose呼び出しを検証しました。
- ローカルHardhatで体験用の共通QR・個別招待と正式用の個別招待から発行し、実レシートと `PassClaimed` から結果を復元しました。匿名のJSON・PNG取得、体験用NFTの正式受付での拒否、正式会員証の失効・再発行と、失効直後の会員限定ページの拒否を確認しました。
- ヘッドレスChromeのPC・スマホ幅で、運営の共通QR、発行の連携、照会不能時の再送防止と結果の復元、受付QRの表示を確認しました。ウォレットは検証用の実装を使いました。
- Bashの起動メニューからDockerの対話シェルを開き、Hardhatのヘルプとローカルチェーンの発行・会員判定・譲渡・焼却を確認しました。配布イメージはレジストリから取得できず、Composeが現在のDockerfileからビルドしたローカルイメージで検証しました。
- 検証用SQLiteを `.backup` で複製し、復元したファイルの整合性と名簿データを確認しました。

### Base Sepoliaの配備前確認（2026年12月5日 JST）

- 公式RPCからチェーンID `84532` と最新・確定ブロックを取得し、体験用と正式用リハーサルの2コントラクトで配備ガスを見積もりました。
- Cloudflareの一時HTTPS配信先で、スマホのブラウザー相当のリクエストを使い、体験用・正式用のJSONとPNGを認証なしで取得しました。4件ともHTTP `200` で、Content-Typeはそれぞれ `application/json`、`image/png` でした。各JSONの `image` が同じオリジンのPNGを指し、PNGの内容がリポジトリ内の画像と一致することを確認しました。ngrokでは同じリクエストに案内ページが返ったため、検証先を切り替えました。
- 一時配信は終了しました。実際の配備先で匿名取得を再確認してから、コントラクトにメタデータURLを設定します。検証用ウォレットの残高は確認時点で0でした。オンチェーンの配備・発行・失効・再発行とMetaMask実機での確認は、テストETHを確保してから進めます。

### 配備環境で記録する項目

| 確認対象 | 記録欄 |
| --- | --- |
| 公開HTTPSの匿名取得 | 一時HTTPSで事前確認済み。配備先のオリジンでJSONとPNGのHTTP応答と確認日時を記録。 |
| Base Sepoliaの体験用発行・画像 | 共通QR・個別招待それぞれの取引、トークンID、PC拡張版とスマホ版のOS・MetaMask版・URL形式・自動検出・手動インポート・表示までの時間。実機未確認。 |
| 正式モードのリハーサル | リハーサル用配備での発行・画像・別端末受付・会員限定ページ・失効・再発行。Base Sepolia実機未確認。 |
| Baseメインネットの正式稼働 | 確認用会員1名の発行・画像・別端末受付・会員限定ページ・失効・再発行、体験用NFTの拒否。本番配備と運営確認後に記録。 |
| 旧教材（Amoy） | 配布イメージでの起動と、Amoyの練習アカウントで発行・会員判定・譲渡・焼却を一巡した取引。公開テストネット未確認。 |
