use serde_json::Value;

pub type AppResult<T> = Result<T, String>;

/// Build the same `{ ok: true, ...payload }` envelope used by the v4 HTTP API.
pub fn ok(payload: Value) -> Value {
    let mut object = match payload {
        Value::Object(map) => map,
        other => serde_json::Map::from_iter([("data".to_string(), other)]),
    };
    object.insert("ok".to_string(), Value::Bool(true));
    Value::Object(object)
}

pub fn err(message: impl Into<String>) -> String {
    message.into()
}
