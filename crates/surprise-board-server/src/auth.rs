use subtle::ConstantTimeEq;
use surprise_board_protocol::ApiToken;

#[derive(Debug, Clone)]
pub struct AuthConfig {
    write_token: ApiToken,
    read_token: Option<ApiToken>,
    trust_proxy_auth: bool,
}

impl AuthConfig {
    #[must_use]
    pub const fn new(
        write_token: ApiToken,
        read_token: Option<ApiToken>,
        trust_proxy_auth: bool,
    ) -> Self {
        Self {
            write_token,
            read_token,
            trust_proxy_auth,
        }
    }

    #[must_use]
    pub const fn read_auth_required(&self) -> bool {
        self.read_token.is_some()
    }

    #[must_use]
    pub fn authorize_write(&self, candidate: Option<&str>) -> bool {
        candidate.is_some_and(|raw| constant_time_eq(raw, self.write_token.expose()))
    }

    #[must_use]
    pub fn authorize_write_request(&self, bearer: Option<&str>, proxy_user: Option<&str>) -> bool {
        self.authorize_write(bearer)
            || (self.trust_proxy_auth && proxy_user.is_some_and(|u| !u.trim().is_empty()))
    }

    #[must_use]
    pub fn authorize_read(&self, candidate: Option<&str>) -> bool {
        let Some(read_token) = &self.read_token else {
            return true;
        };
        candidate.is_some_and(|raw| {
            constant_time_eq(raw, read_token.expose())
                || constant_time_eq(raw, self.write_token.expose())
        })
    }

    #[must_use]
    pub fn authorize_read_request(
        &self,
        candidate: Option<&str>,
        proxy_user: Option<&str>,
        has_auth_header: bool,
    ) -> bool {
        if self.trust_proxy_auth && proxy_user.is_some_and(|u| !u.trim().is_empty()) {
            return true;
        }
        if self.trust_proxy_auth && has_auth_header && self.read_token.is_none() {
            return self.authorize_write(candidate);
        }
        self.authorize_read(candidate)
    }
}

fn constant_time_eq(lhs: &str, rhs: &str) -> bool {
    let a = lhs.as_bytes();
    let b = rhs.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

#[must_use]
pub fn extract_bearer(header_value: Option<&str>) -> Option<&str> {
    let raw = header_value?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    None
}
