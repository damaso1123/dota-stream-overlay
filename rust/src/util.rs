//! util.rs - tiny helpers that copy JavaScript's loose rules.
//!
//! Dota's JSON is messy: a field can be missing, null, a number or a string depending on the patch.
//! In JS the old code just wrote `num(h.level, 1)` or `p.name || ''`. Rust is strict, so these helpers
//! give us the same forgiving behaviour in one place, which keeps the rest of the code readable.
use serde_json::{json, Value};

/// A finite number from a JSON value, or the default. (JS: `typeof v === 'number' && isFinite(v) ? v : d`)
pub fn num(v: &Value, default: f64) -> f64 {
    match v.as_f64() {
        Some(x) if x.is_finite() => x,
        _ => default,
    }
}

/// f64 -> JSON, printing whole numbers as integers (5, not 5.0) like JavaScript does.
pub fn numv(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9e15 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

/// JavaScript "truthiness": null/false/0/"" are false, everything else is true.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(v)` for the few types we meet (strings, numbers, bools).
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => match n.as_f64() {
            Some(x) if x.fract() == 0.0 && x.abs() < 9e15 => (x as i64).to_string(),
            _ => n.to_string(),
        },
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

/// Current time in milliseconds since 1970 (JS `Date.now()`).
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Merge `patch` into `base` recursively. Objects merge key by key, everything else is replaced.
/// This is how a small settings change like {"screen":{"portrait":{"auto":false}}} only touches one value.
pub fn deep_merge(base: &mut Value, patch: &Value) {
    if let (Value::Object(b), Value::Object(p)) = (&mut *base, patch) {
        for (k, v) in p {
            match b.get_mut(k) {
                Some(slot) if slot.is_object() && v.is_object() => deep_merge(slot, v),
                _ => {
                    b.insert(k.clone(), v.clone());
                }
            }
        }
    } else {
        *base = patch.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truthy_matches_javascript() {
        assert!(!truthy(&json!(null)) && !truthy(&json!(0)) && !truthy(&json!("")) && !truthy(&json!(false)));
        assert!(truthy(&json!("0")) && truthy(&json!(1)) && truthy(&json!({})) && truthy(&json!([])));
    }

    #[test]
    fn whole_numbers_print_without_decimals() {
        assert_eq!(numv(5.0).to_string(), "5");
        assert_eq!(numv(5.5).to_string(), "5.5");
        assert_eq!(js_string(&json!(12345)), "12345");
    }

    #[test]
    fn deep_merge_only_touches_what_you_send() {
        let mut base = json!({ "a": { "x": 1, "y": 2 }, "b": 1 });
        deep_merge(&mut base, &json!({ "a": { "y": 9 }, "c": [1, 2] }));
        assert_eq!(base, json!({ "a": { "x": 1, "y": 9 }, "b": 1, "c": [1, 2] }));
    }
}
