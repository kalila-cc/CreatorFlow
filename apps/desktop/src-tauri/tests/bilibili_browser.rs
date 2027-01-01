//! Exercise the MCP / WS boundary without credentials, Chrome or external network access.
use creatorflow_lib::models::{CreateAccountRequest, DEFAULT_ACCOUNT_ID};
use creatorflow_lib::{bind_and_start_server, server::build_router, state::AppConfig};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn send(ws: &mut Socket, kind: &str, payload: Value) {
    let event = json!({"type": kind, "payload": payload});
    ws.send(Message::Text(event.to_string().into()))
        .await
        .unwrap();
}

async fn receive(ws: &mut Socket, kind: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let event: Value = serde_json::from_str(&event).unwrap();
            if event["type"] == kind {
                return event["payload"].clone();
            }
            assert!(!event["type"].as_str().unwrap().starts_with("bilibili."));
        }
    })
    .await
    .unwrap()
}

// A pong is ordered after processing earlier messages on the same socket.
async fn sync(ws: &mut Socket) {
    send(ws, "ping", json!({})).await;
    receive(ws, "pong").await;
}

async fn announce(ws: &mut Socket, id: &str, account: &str, enabled: bool) {
    send(
        ws,
        "extension.heartbeat",
        json!({
            "clientId": id, "accountId": account, "bilibiliQuery": enabled
        }),
    )
    .await;
    sync(ws).await;
}

#[tokio::test]
async fn only_the_paired_query_socket_can_receive_and_answer_a_query() {
    let tmp = tempfile::tempdir().unwrap();
    let (addr, state, listener) = bind_and_start_server(AppConfig {
        host: "127.0.0.1".into(),
        port: 0,
        allow_seed: false,
        db_path: tmp.path().join("test.db"),
        media_dir: tmp.path().join("media"),
    })
    .await
    .unwrap();
    let second = state
        .db
        .create_account(CreateAccountRequest {
            name: "第二个工作区".into(),
            ..Default::default()
        })
        .unwrap()
        .id;
    let mut broadcasts = state.ws_tx.subscribe();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });
    let url = format!("ws://{addr}/ws");
    let (mut first, _) = connect_async(&url).await.unwrap();
    let (mut other, _) = connect_async(&url).await.unwrap();
    let request = json!({
        "jsonrpc":"2.0","id":1,"method":"tools/call",
        "params":{"name":"bilibili_recommend_tags","arguments":{"title":"observing birds"}}
    });
    let call = |account: Option<&str>| {
        let mut body = request.clone();
        if let Some(account) = account {
            body["params"]["arguments"]["accountId"] = json!(account);
        }
        tokio::spawn(async move {
            let reply: Value = reqwest::Client::new()
                .post(format!("http://{addr}/mcp"))
                .timeout(Duration::from_secs(4))
                .json(&body)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            reply["result"]["structuredContent"].clone()
        })
    };

    // Missing query support, an unbound account and an ambiguous profile all fail locally.
    send(
        &mut first,
        "extension.hello",
        json!({"clientId":"first","accountId":DEFAULT_ACCOUNT_ID}),
    )
    .await;
    sync(&mut first).await;
    announce(&mut other, "other", "", true).await;
    assert_eq!(call(None).await.unwrap()["kind"], "browser");
    announce(&mut first, "first", DEFAULT_ACCOUNT_ID, true).await;
    announce(&mut other, "other", DEFAULT_ACCOUNT_ID, true).await;
    assert_eq!(
        call(Some(DEFAULT_ACCOUNT_ID)).await.unwrap()["kind"],
        "browser"
    );
    announce(&mut other, "other", &second, true).await;
    assert_eq!(call(None).await.unwrap()["kind"], "browser");
    assert_eq!(call(Some("missing")).await.unwrap()["kind"], "browser");

    let call1 = call(Some(DEFAULT_ACCOUNT_ID));
    let query = receive(&mut first, "bilibili.query").await;
    assert_eq!(query["args"], request["params"]["arguments"]);
    assert_eq!(query["accountId"], DEFAULT_ACCOUNT_ID);
    assert_eq!(query["tool"], "bilibili_recommend_tags");
    let answer = |account: &str, tag: &str| {
        json!({
            "requestId":query["requestId"], "accountId":account,
            "reply":{"httpStatus":200,"data":{"code":0,"data":[{"tag":tag}]}}
        })
    };
    send(
        &mut other,
        "bilibili.result",
        answer(DEFAULT_ACCOUNT_ID, "wrong socket"),
    )
    .await;
    sync(&mut other).await;
    send(
        &mut first,
        "bilibili.result",
        answer(&second, "wrong account"),
    )
    .await;
    announce(&mut first, "first", DEFAULT_ACCOUNT_ID, true).await;
    send(
        &mut first,
        "bilibili.result",
        answer(DEFAULT_ACCOUNT_ID, "wildlife"),
    )
    .await;
    assert_eq!(call1.await.unwrap()["tags"], json!(["wildlife"]));

    announce(&mut other, "other", &second, false).await;
    let call2 = call(None);
    let next = receive(&mut first, "bilibili.query").await;
    assert_ne!(query["requestId"], next["requestId"]);
    send(
        &mut first,
        "bilibili.result",
        answer(DEFAULT_ACCOUNT_ID, "stale"),
    )
    .await;
    announce(&mut first, "first", DEFAULT_ACCOUNT_ID, false).await;
    assert_eq!(call2.await.unwrap()["kind"], "browser");

    announce(&mut first, "first", DEFAULT_ACCOUNT_ID, true).await;
    let call3 = call(None);
    receive(&mut first, "bilibili.query").await;
    first.close(None).await.unwrap();
    assert_eq!(call3.await.unwrap()["kind"], "browser");
    while let Ok(event) = broadcasts.try_recv() {
        assert!(!event.event_type.starts_with("bilibili."));
        assert!(!event.payload.to_string().contains("observing birds"));
    }
    server.abort();
}

#[tokio::test]
async fn form_tools_are_bound_to_one_ready_review_job_and_never_enqueue() {
    use creatorflow_lib::models::{
        CreateWorkRequest, EnqueuePublishJobsRequest, JobProgressUpdate, PatchWorkRequest,
        PlatformId, PublishJobStatus,
    };
    let tmp = tempfile::tempdir().unwrap();
    let (addr, state, listener) = bind_and_start_server(AppConfig {
        host: "127.0.0.1".into(),
        port: 0,
        allow_seed: false,
        db_path: tmp.path().join("test.db"),
        media_dir: tmp.path().join("media"),
    })
    .await
    .unwrap();
    let db = state.db.clone();
    let video = tmp.path().join("demo.mp4");
    std::fs::write(&video, b"abc").unwrap();
    let work = db
        .create_work(CreateWorkRequest {
            common: json!({"title":"Original","video":{"localPath":video,"fileName":"demo.mp4","sizeBytes":3}}),
            ..Default::default()
        })
        .unwrap();
    let job = db
        .enqueue_publish_jobs(EnqueuePublishJobsRequest {
            work_ids: vec![work.id.clone()],
            platforms: Some(vec![PlatformId::Bilibili]),
            ..Default::default()
        })
        .unwrap()
        .jobs
        .remove(0);
    let server = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });
    let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    announce(&mut ws, "review", DEFAULT_ACCOUNT_ID, true).await;
    let call = |name: &str, arguments: Value| {
        let req = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}});
        tokio::spawn(async move {
            let reply: Value = reqwest::Client::new()
                .post(format!("http://{addr}/mcp"))
                .timeout(Duration::from_secs(4))
                .json(&req)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            reply["result"]["structuredContent"].clone()
        })
    };
    let inspect = "bilibili_inspect_form";
    let refill = "bilibili_refill_form";
    let target = json!({"jobId":job.id});
    for bad in [
        json!({"jobId":job.id,"fields":[]}),
        json!({"jobId":job.id,"fields":["publish"]}),
        json!({"jobId":job.id,"fields":["tags","tags"]}),
        json!({"jobId":job.id,"fields":["title"],"tagMode":"replace"}),
        json!({"jobId":job.id,"fields":["tags"],"tabId":23}),
        json!({"jobId":job.id,"fields":["tags"],"reconnect":true}),
        json!({"jobId":job.id,"fields":["title"],"overrides":{"video":"other.mp4"}}),
        json!({"jobId":job.id,"fields":["tags"],"overrides":{"title":"Test"}}),
        json!({"jobId":job.id,"fields":["cover"],"overrides":{"cover":"test"}}),
    ] {
        assert_eq!(call(refill, bad).await.unwrap()["kind"], "invalidArguments");
    }
    assert_eq!(call(inspect, target.clone()).await.unwrap()["kind"], "job");
    let ready = db
        .update_publish_job_progress(JobProgressUpdate {
            job_id: job.id.clone(),
            status: PublishJobStatus::ReadyToPublish,
            tab_id: Some(42),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        call(inspect, target.clone()).await.unwrap()["kind"],
        "browser"
    );
    send(&mut ws, "extension.heartbeat", json!({
        "clientId":"review","accountId":DEFAULT_ACCOUNT_ID,"bilibiliQuery":true,"bilibiliForm":true
    })).await;
    sync(&mut ws).await;

    let snapshot = json!({"title":"Original","videoReady":true,"coverReady":true,"other":"not exposed",
            "replacement":{"available":true,"extra":"ignore old extension diagnostics"}});
    let check = call(inspect, target);
    let frame = receive(&mut ws, "bilibili.form").await;
    assert_eq!(
        frame["args"],
        json!({"jobId":job.id,"workId":work.id,"tabId":42})
    );
    send(
        &mut ws,
        "bilibili.result",
        json!({
            "requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,"reply":{"form":snapshot}
        }),
    )
    .await;
    let data = check.await.unwrap();
    assert_eq!(data["form"]["title"], "Original");
    assert!(data["form"].get("other").is_none());
    assert_eq!(data["form"]["replacement"], json!({"available":true}));
    let connect = call(inspect, json!({"jobId":job.id,"reconnect":true}));
    let frame = receive(&mut ws, "bilibili.form").await;
    assert_eq!(
        frame["args"]["identity"]["hashes"][0],
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert!(frame["args"]["identity"].get("title").is_none());
    send(
        &mut ws,
        "bilibili.result",
        json!({
            "requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
            "reply":{"form":snapshot,"reconnected":true,"sourceMatch":"content"}
        }),
    )
    .await;
    let response = connect.await.unwrap();
    assert_eq!(response["sourceMatch"], "content");
    assert!(response.get("identity").is_none());
    db.patch_work(
        &work.id,
        PatchWorkRequest {
            common: Some(json!({"title":"Revised"})),
            ..Default::default()
        },
    )
    .unwrap();
    let write = call(
        refill,
        json!({"jobId":job.id,"fields":["title"],"overrides":{"title":"Test only"}}),
    );
    let frame = receive(&mut ws, "bilibili.form").await;
    assert_eq!(frame["args"]["work"]["common"]["title"], "Revised");
    assert_eq!(
        frame["args"]["work"]["platforms"]["bilibili"]["titleOverride"],
        "Test only"
    );
    assert!(db
        .get_work(&work.id)
        .unwrap()
        .platforms
        .bilibili
        .title_override
        .is_none());
    assert_eq!(frame["args"]["tagMode"], "append");
    assert_eq!(frame["args"]["fields"], json!(["title"]));
    send(&mut ws,"bilibili.result",json!({
        "requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
        "reply":{"form":{"title":"Revised","videoReady":true,"coverReady":true},"fillReport":{
            "workId":work.id,"platform":"bilibili","startedAt":"start","finishedAt":"end",
            "successCount":1,"warningCount":0,"errorCount":0,
            "steps":[{"step":"title","label":"Title","status":"success","message":"OK","durationMs":1}]
        }}
    })).await;
    let result = write.await.unwrap();
    assert_eq!(result["fillReport"]["successCount"], 1);
    assert_eq!(result["form"]["title"], "Revised");
    let replace = "bilibili_replace_video";
    let candidate = tmp.path().join("new.mp4");
    let bytes = b"....ftypisom....................test fixture video";
    std::fs::write(&candidate, bytes).unwrap();
    for bad in [
        json!({"jobId":job.id,"localPath":"relative.mp4"}),
        json!({"jobId":job.id,"localPath":candidate,"tabId":42}),
        json!({"jobId":job.id,"localPath":candidate,"publish":true}),
    ] {
        assert_eq!(
            call(replace, bad).await.unwrap()["kind"],
            "invalidArguments"
        );
    }
    // A name or bare task binding cannot authorize replacing the video.
    for method in ["confirmedName", "originalUpload"] {
        let blocked = call(replace, json!({"jobId":job.id,"localPath":candidate}));
        let frame = receive(&mut ws, "bilibili.form").await;
        assert_eq!(frame["tool"], inspect);
        assert!(frame["args"]["identity"].get("videoPath").is_none());
        send(&mut ws,"bilibili.result",json!({"requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
            "reply":{"sourceMatch":method,"form":{"videoReady":true,"replacement":{"available":true}}}})).await;
        assert_eq!(blocked.await.unwrap()["code"], "sourceCheck");
    }
    let start = call(replace, json!({"jobId":job.id,"localPath":candidate}));
    let frame = receive(&mut ws, "bilibili.form").await;
    assert_eq!(frame["tool"], inspect);
    send(&mut ws,"bilibili.result",json!({"requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
        "reply":{"sourceMatch":"document","form":{"videoReady":true,"replacement":{"available":true}}}})).await;
    let frame = receive(&mut ws, "bilibili.form").await;
    assert_eq!(frame["tool"], replace);
    assert_eq!(frame["args"]["tabId"], 42);
    assert_eq!(frame["args"]["verifyOnly"], false);
    assert!(frame["args"]["sourceCheck"].get("videoPath").is_none());
    assert!(frame["args"]["replacement"].get("videoPath").is_none());
    let url = format!(
        "http://{addr}/api/v1/works/{}/asset/replacement-{}",
        work.id,
        frame["args"]["assetToken"].as_str().unwrap()
    );
    assert_eq!(
        &reqwest::get(&url).await.unwrap().bytes().await.unwrap()[..],
        bytes
    );
    send(
        &mut ws,
        "bilibili.result",
        json!({"requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
        "reply":{"status":"uploading","assetToken":frame["args"]["assetToken"],"form":snapshot}}),
    )
    .await;
    assert_eq!(start.await.unwrap()["status"], "uploading");
    assert_eq!(reqwest::get(&url).await.unwrap().status(), 404);
    assert_eq!(
        db.get_work(&work.id).unwrap().common.video,
        work.common.video
    );
    for good in [false, true] {
        let check = call(
            replace,
            json!({"jobId":job.id,"localPath":candidate,"verifyOnly":true}),
        );
        let frame = receive(&mut ws, "bilibili.form").await;
        assert_eq!(frame["args"]["verifyOnly"], true);
        let key = if good { "replacement" } else { "sourceCheck" };
        send(&mut ws,"bilibili.result",json!({"requestId":frame["requestId"],"accountId":DEFAULT_ACCOUNT_ID,
            "reply":{"status":"replaced","assetToken":frame["args"]["assetToken"],"form":snapshot,"proof":frame["args"][key]}})).await;
        let reply = check.await.unwrap();
        let current = db.get_work(&work.id).unwrap();
        assert_eq!(current.common.title, "Revised");
        if good {
            assert_eq!(reply["status"], "replaced");
            assert_eq!(
                std::fs::read(&current.common.video.local_path).unwrap(),
                bytes
            );
            assert_eq!(std::fs::read(&video).unwrap(), b"abc");
        } else {
            assert_eq!(reply["code"], "replacementUnknown");
            assert_eq!(current.common.video, work.common.video);
        }
    }
    assert_eq!(
        db.list_publish_jobs(None, Some(work.id), None, Some(10))
            .unwrap(),
        vec![ready]
    );
    server.abort();
}
