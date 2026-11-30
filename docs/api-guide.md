# 汎用SQL データ投入のAPI

[Swagger UI](http://127.0.0.1:3560/docs)で操作ごとのリクエストと応答を確認できます。[OpenAPI JSON](http://127.0.0.1:3560/openapi.json)はAPIクライアントへの読み込み、[ReDoc](http://127.0.0.1:3560/redoc)はモデル参照に使えます。

## 最初のリクエスト

VM内でアプリに向けて実行します。別のURLで開いている場合は同じHTTPアドレスに読み替えます。

```sh
base='http://127.0.0.1:3560'
curl -fsS "$base/healthz"
curl -fsS "$base/api/info"
curl -fsS "$base/api/preview" \
  -H 'Content-Type: application/json' \
  --data-binary @docs/examples/sql-beginner.json
```

アプリの応答、種類と設定情報、合成データの一部を確認できます。`records` に見本があります。

## 操作を選ぶ

| 目的 | メソッドとパス | 結果や注意点 |
| --- | --- | --- |
| アプリの応答確認 | GET /healthz | 接続先とは別にアプリの応答を調べます。 |
| 設定スキーマを取得 | GET /api/info、GET /api/schemas | 設定の型や既定値の確認に使います。 |
| 生成値の確認 | POST /api/preview | データの一部を作り、外部には書き込みません。 |
| 接続設定を一覧・保存・確認 | GET／POST /api/connections、POST /api/connections/{identity}/test | 疎通確認は接続先へアクセスします。 |
| プリセットの検索・取得・検証・保存・削除 | `/api/preset-editor` | 使い分けは下の「プリセット編集のAPI」を参照してください。 |
| 実行を受け付ける | POST /api/runs | 202は受付です。応答の id を控え、run_id に指定します。 |
| 状態を調べる | GET /api/runs/{run_id} | 完了、失敗、停止を履歴で判断します。 |
| 停止を要求する | POST /api/runs/{run_id}/stop | 確定済みの出力が残る場合があります。 |

## プリセット編集のAPI

従来の `POST /api/presets/{identity}` も新規作成のみです。使用済みIDには `409 Conflict` を返します。更新は編集APIで現行の `revision` を取得し、`If-Match` を付けた `PUT` で行います。版の照合には保存日時 `updated_at` も使います。

設定のみを扱うクライアントには次の操作を使えます。管理認証が有効な環境では、アプリと同じ管理権限が必要です。接続を表す値には接続IDを指定します。

| 目的 | メソッドとパス | リクエストと結果 |
| --- | --- | --- |
| 名前、タグ、同梱／保存済みの区分を確認 | `GET /api/preset-editor` | `presets` にメタデータが入ります。 |
| 編集する設定と版を取得 | `GET /api/preset-editor/{identity}` | `spec` と、編集・削除時に使う `revision` が返ります。 |
| 設定を検証 | `POST /api/preset-editor/validate` | 本文は `{"spec": {...}, "tags": ["試験"]}` です。検証後の設定は応答の `spec` で受け取ります。 |
| 見本を確認 | `POST /api/preview` | 検証応答の `spec` オブジェクトをそのまま本文に使います。`writes` が `false` であることを確認します。 |
| 別名で保存 | `POST /api/preset-editor` | `id`、`spec`、`tags` を送ります。既存の保存済みIDとの重複は409です。 |
| 上書き保存 | `PUT /api/preset-editor/{identity}` | `spec` と `tags` を送り、取得時の `revision` を引用符で囲んで `If-Match` に付けます。 |
| 保存済みを削除 | `DELETE /api/preset-editor/{identity}` | 引用符付きの `If-Match` を付けます。リクエスト本文は不要です。 |

`POST` と `PUT` の本文には `Content-Type: application/json` を指定します。更新・削除は `If-Match` がなければ428、版が変わっていれば412です。412では最新の版を取得して差分を確認します。同梱のひな型に対する保存・削除は403です。検証エラーの422では `detail` の項目と説明を確認します。

AIには照会、検証、プレビューを使う方針を伝えます。プリセットの保存・削除は運用者の指示を確認してから行い、外部書き込みや公開は、実行画面または実行APIで条件と承認手順を確認します。[画面での操作](preset-guide.md) · [テンプレート作成ハーネス](AI_TEMPLATE_HARNESS.md)

## このアプリで取得できる結果

`POST /api/table/ddl` はDDLを表示し、`POST /api/table/inspect` は既存列を読み取ります。`POST /api/table/prepare` はテーブル作成を伴います。`POST /api/runs` は書き込みを受け付けます。テーブル名・接続リビジョン・主キーを試験先と照合してください。

## 認証とPOST

管理画面の認証を設定した環境では、管理APIにも同じ認証が必要です。接続先の資格情報は環境側で管理します。


POSTには `Content-Type: application/json` を付けます。入力のない停止操作をcurlで呼ぶ場合は `--data '{}'` を付けます。ブラウザーからの変更操作は同一オリジンで実行します。

## 実行前に接続先と操作を確認する

外部の宛先への書き込み・送信、公開の開始、SQLのテーブル作成や行の変更には実行前の確認が必要です。プレビューと計画は生成・送信・書き込みを開始しません。

1. 実行パス（例 `/api/runs`、`/api/table/prepare`、`/api/start`）と送信するJSONを `{"path":"…","payload":{…}}` の形で `POST /api/operations/plan` に渡します。
2. 応答の `summary` にある操作、出力先、版、テーブル・件数を確認します。ログの開始URLに `profile_revision` を使う場合は、計画のJSONにも同じ値を指定します。
3. `confirmation_required` が `true` のときは、同じ設定と `X-Operation-Confirmation` ヘッダーで実行します。トークンは短時間で失効し、1回だけ使用できます。設定または接続先の版が変わると再確認が必要です。

HTTP 428では本文の `detail` を確認します。未指定なら計画を確認し、有効期限切れや使用済みなら人が計画を作り直します。操作・設定・接続先の版が合わない場合は、実行したい内容で計画を取り直してください。人が確認用ファイルを作るときはCLIの `plan` コマンドを使います。

## エラーの見方

| HTTP | 確認すること |
| --- | --- |
| 428 | `detail` の `code` を確認します。`confirmation_required` は未指定、`confirmation_expired` は期限切れ、`confirmation_invalid` は不明または使用済み、`confirmation_mismatch` は操作・設定・版の不一致です。 |
| 422 | `detail` の場所と説明を読み、JSONのキー・型・値を直します。 |
| 403 / 413 / 415 | 操作元、リクエストサイズ、Content-Typeを確認します。 |
| 409 | 実行中、接続の変更、データの競合を操作の説明と照合します。 |
| 500 | サーバー側の予期しないエラーです。再実行前に対象と履歴を確認します。 |

[設定リファレンス](settings-reference.md) · [JSONの書き方](template-guide.md)

[CLI・MCPの使い方](mcp.md)

確認プランと実行には同じ管理APIの権限が必要です。トークンは送信内容と接続先の取り違えを防ぎます。管理権限を持つクライアントは計画と実行の両方を呼べるため、承認者を分ける運用では管理資格情報の配布も制限してください。MCPは既定で見本・検証・参照だけを公開します。
