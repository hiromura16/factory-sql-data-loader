"""既存APIと編集APIを同時に使っても誤上書きされないことを確認する。"""

from concurrent.futures import ThreadPoolExecutor

from test_preset_editor import EDITOR, create, draft, get, match
from test_preset_editor import bundled as bundled
from test_preset_editor import client as client


def test_legacy_post_never_replaces_existing_user_preset(client, bundled):
    """従来の新規作成レスポンスを保ち、ID衝突時は一方も上書きしない。"""
    identity = "legacy-created"
    old_path = f"/api/presets/{identity}"
    path = f"{EDITOR}/{identity}"
    initial = draft(bundled, "従来APIで作成")
    result = client.post(old_path, json=initial["spec"])
    assert result.status_code == 200, result.text
    assert set(result.json()) == {"id", "name", "spec"}
    saved = get(client, path)
    assert saved["updated_at"] is not None
    duplicate = draft(bundled, "同一IDで作成を拒否")
    assert client.post(old_path, json=duplicate["spec"]).status_code == 409
    assert client.post(EDITOR, json={"id": identity, **duplicate}).status_code == 409
    assert get(client, path) == saved
    assert client.put(path, json=duplicate, headers=match(saved)).status_code == 200

    from_editor = create(client, bundled, "editor-created")
    assert client.post("/api/presets/editor-created", json=duplicate["spec"]).status_code == 409
    assert get(client, f"{EDITOR}/editor-created") == from_editor


def test_concurrent_create_modes_never_implicitly_update(client, bundled):
    """従来APIと編集APIが同じIDを同時に作っても片方だけが成功する。"""
    identity = "concurrent-create"

    def from_legacy():
        return client.post(
            f"/api/presets/{identity}",
            json=draft(bundled, "従来APIから保存")["spec"],
        )

    def from_editor():
        return client.post(
            EDITOR, json={"id": identity, **draft(bundled, "編集APIから保存")}
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        legacy = pool.submit(from_legacy)
        editor = pool.submit(from_editor)
        results = [legacy.result(), editor.result()]
    assert sorted(response.status_code for response in results) in ([200, 409], [201, 409])
    winning = next(response.json() for response in results if response.is_success)
    assert get(client, f"{EDITOR}/{identity}")["name"] == winning["name"]


def test_save_same_data_advances_timestamp_and_invalidates_older_revision(client, bundled):
    """同じ内容でも更新時刻が進み、古い条件での再更新を拒否する。"""
    item = create(client, bundled)
    path = f"{EDITOR}/{item['id']}"
    body = {"spec": item["spec"], "tags": item["tags"]}
    result = client.put(path, json=body, headers=match(item))
    assert result.status_code == 200, result.text
    saved = result.json()
    assert saved["updated_at"] != item["updated_at"]
    assert saved["revision"] != item["revision"]
    assert client.put(path, json=body, headers=match(item)).status_code == 412
