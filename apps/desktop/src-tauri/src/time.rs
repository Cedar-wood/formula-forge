use crate::error::{AppError, AppResult};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn unix_time_ms() -> AppResult<i64> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AppError::InvalidInput("系统时间早于 Unix epoch"))?;
    i64::try_from(duration.as_millis())
        .map_err(|_| AppError::InvalidInput("系统时间超出支持范围"))
}
