"""
Serviço de transcrição batch (MVP.md §4 / Arquitetura.md §3.2).

Modelo faster-whisper fica residente em RAM (carregado uma vez no boot do
processo) — é a única otimização que importa aqui, já que o bot chama esse
serviço em paralelo, por segmento, e não em tempo real.
"""

import logging
import os
import tempfile

from fastapi import FastAPI, File, HTTPException, UploadFile
from faster_whisper import WhisperModel

MODEL_SIZE = os.environ.get("WHISPER_MODEL_SIZE", "small")
DEVICE = os.environ.get("WHISPER_DEVICE", "cpu")
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")
LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "pt")

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("whisper-service")

app = FastAPI(title="Daily Bot — Whisper Service")

logger.info("Carregando faster-whisper (%s, device=%s, compute=%s)...", MODEL_SIZE, DEVICE, COMPUTE_TYPE)
model = WhisperModel(MODEL_SIZE, device=DEVICE, compute_type=COMPUTE_TYPE)
logger.info("Modelo carregado e residente em RAM.")


@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL_SIZE, "device": DEVICE}


@app.post("/transcribe")
async def transcribe(file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".wav"):
        raise HTTPException(400, "Envie um .wav (16kHz mono — é o formato que o bot já gera)")

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        tmp.write(await file.read())
        tmp_path = tmp.name

    try:
        segments, info = model.transcribe(
            tmp_path,
            language=LANGUAGE,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300},
        )
        text = " ".join(seg.text.strip() for seg in segments).strip()
        return {
            "text": text,
            "language": info.language,
            "language_probability": info.language_probability,
            "duration": info.duration,
        }
    except Exception as exc:  # noqa: BLE001 — resposta de erro genérica pro chamador decidir o retry
        logger.exception("Falha transcrevendo %s", file.filename)
        raise HTTPException(500, f"Falha na transcrição: {exc}") from exc
    finally:
        os.unlink(tmp_path)
