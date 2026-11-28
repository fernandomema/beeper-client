//! Verificación por emojis contra otra sesión del mismo usuario. Al terminar,
//! la otra sesión envía las claves de firma cruzada y de la copia de seguridad.

use anyhow::{Context, Result};
use matrix_sdk::encryption::verification::{
    SasState, SasVerification, VerificationRequest, VerificationRequestState,
};
use matrix_sdk::{
    ruma::{events::key::verification::request::ToDeviceKeyVerificationRequestEvent, OwnedUserId},
    Client,
};
use serde::Serialize;

use crate::Session;

#[derive(Default)]
pub(crate) struct Flow {
    request: Option<VerificationRequest>,
    /// Solicitud de otra sesión nuestra que aún no se ha contestado.
    incoming: Option<(OwnedUserId, String)>,
    sas: Option<SasVerification>,
    trace: String,
}

#[derive(Serialize)]
pub struct EmojiItem {
    pub symbol: String,
    pub description: String,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum VerificationStatus {
    Idle,
    Waiting,
    Compare { emojis: Vec<EmojiItem> },
    Confirmed,
    Done,
    Cancelled { reason: String },
}

impl Session {
    /// Escucha las verificaciones que piden otras sesiones de la cuenta.
    pub(crate) fn watch_verification(&self) {
        let flow = self.verification.clone();
        self.client.add_event_handler(
            move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
                let flow = flow.clone();
                async move {
                    // Solo las de nuestra propia cuenta.
                    if client.user_id() == Some(&*event.sender) {
                        let id = event.content.transaction_id.to_string();
                        flow.lock().await.incoming = Some((event.sender, id));
                    }
                }
            },
        );
    }

    /// Hay una solicitud pendiente de contestar.
    pub async fn incoming_verification(&self) -> bool {
        let Some((user, id)) = self.verification.lock().await.incoming.clone() else {
            return false;
        };
        let request = self
            .client
            .encryption()
            .get_verification_request(&user, &id)
            .await;
        let open = request.is_some_and(|r| !r.is_done() && !r.is_cancelled() && !r.is_passive());
        if !open {
            self.verification.lock().await.incoming = None;
        }
        open
    }

    pub async fn answer_verification(&self, accept: bool) -> Result<()> {
        let incoming = self.verification.lock().await.incoming.take();
        let (user, id) = incoming.context("no hay ninguna solicitud")?;
        let request = self
            .client
            .encryption()
            .get_verification_request(&user, &id)
            .await;
        let request = request.context("la solicitud ha caducado")?;
        if accept {
            request.accept().await?;
            *self.verification.lock().await = Flow {
                request: Some(request),
                ..Default::default()
            };
        } else {
            request.cancel().await?;
        }
        Ok(())
    }

    pub async fn is_verified(&self) -> Result<bool> {
        let device = self.client.encryption().get_own_device().await?;
        Ok(device.is_some_and(|d| d.is_verified_with_cross_signing()))
    }

    /// Pide la verificación al resto de sesiones del usuario.
    pub async fn start_verification(&self) -> Result<()> {
        let user = self.client.user_id().context("sin sesión")?;
        let identity = self
            .client
            .encryption()
            .request_user_identity(user)
            .await?
            .context("la cuenta no tiene firma cruzada; actívala en tu otro cliente")?;
        let request = identity.request_verification().await?;
        *self.verification.lock().await = Flow {
            request: Some(request),
            ..Default::default()
        };
        Ok(())
    }

    /// Avanza la verificación y devuelve su estado. La interfaz lo consulta periódicamente.
    pub async fn verification_status(&self) -> Result<VerificationStatus> {
        let mut flow = self.verification.lock().await;
        let Some(request) = flow.request.clone() else {
            return Ok(VerificationStatus::Idle);
        };

        // El estado se relee en cada consulta: si ambos lados inician la comparación
        // a la vez, el SDK puede sustituir nuestro objeto SAS por el del otro.
        let state = request.state();
        let name = match &state {
            VerificationRequestState::Created { .. } => "created",
            VerificationRequestState::Requested { .. } => "requested",
            VerificationRequestState::Ready { .. } => "ready",
            VerificationRequestState::Transitioned { .. } => "transitioned",
            VerificationRequestState::Done => "done",
            VerificationRequestState::Cancelled(_) => "cancelled",
        };
        match state {
            VerificationRequestState::Ready { .. } if flow.sas.is_none() => {
                flow.sas = request.start_sas().await?;
            }
            VerificationRequestState::Transitioned { verification } => {
                flow.sas = verification.sas();
            }
            VerificationRequestState::Done => return Ok(VerificationStatus::Done),
            VerificationRequestState::Cancelled(info) => {
                eprintln!("verificación cancelada: {}", info.reason());
                return Ok(VerificationStatus::Cancelled {
                    reason: info.reason().to_owned(),
                });
            }
            _ => {}
        }

        // Traza solo los cambios de estado; nunca emojis ni claves.
        let sas_name = flow.sas.as_ref().map(|sas| {
            let state = match sas.state() {
                SasState::Created { .. } => "created",
                SasState::Started { .. } => "started",
                SasState::Accepted { .. } => "accepted",
                SasState::KeysExchanged { .. } => "keys_exchanged",
                SasState::Confirmed => "confirmed",
                SasState::Done { .. } => "done",
                SasState::Cancelled(_) => "cancelled",
            };
            state.to_owned()
        });
        let trace = format!("petición={name} sas={}", sas_name.as_deref().unwrap_or("-"));
        if flow.trace != trace {
            eprintln!("verificación: {trace}");
            flow.trace = trace;
        }

        // `Started` significa que el otro lado ha iniciado la comparación y espera
        // que la aceptemos. `we_started()` no sirve aquí: indica quién pidió la verificación.
        if let Some(sas) = &flow.sas {
            if matches!(sas.state(), SasState::Started { .. }) {
                sas.accept().await?;
            }
        }

        let Some(sas) = &flow.sas else {
            return Ok(VerificationStatus::Waiting);
        };
        Ok(match sas.state() {
            SasState::KeysExchanged {
                emojis: Some(short),
                ..
            } => VerificationStatus::Compare {
                emojis: short
                    .emojis
                    .iter()
                    .map(|e| EmojiItem {
                        symbol: e.symbol.to_owned(),
                        description: e.description.to_owned(),
                    })
                    .collect(),
            },
            SasState::Confirmed => VerificationStatus::Confirmed,
            SasState::Done { .. } => VerificationStatus::Done,
            SasState::Cancelled(info) => VerificationStatus::Cancelled {
                reason: info.reason().to_owned(),
            },
            _ => VerificationStatus::Waiting,
        })
    }

    /// El usuario confirma que los emojis coinciden.
    pub async fn confirm_verification(&self) -> Result<()> {
        let sas = self.verification.lock().await.sas.clone();
        sas.context("no hay emojis que confirmar")?
            .confirm()
            .await?;
        Ok(())
    }

    /// Cancela. Con `mismatch` avisa de que los emojis no coinciden.
    pub async fn cancel_verification(&self, mismatch: bool) -> Result<()> {
        let flow = std::mem::take(&mut *self.verification.lock().await);
        match (flow.sas, flow.request) {
            (Some(sas), _) if mismatch => sas.mismatch().await?,
            (Some(sas), _) => sas.cancel().await?,
            (None, Some(request)) => request.cancel().await?,
            (None, None) => {}
        }
        Ok(())
    }
}
