import json
import torch
import numpy as np
import io
import asyncio
import uuid
import time
import threading
import subprocess
import tempfile
import os
import bcrypt
from imageio_ffmpeg import get_ffmpeg_exe
from pathlib import Path
from fastapi import FastAPI, UploadFile, File, HTTPException,Form, WebSocket, WebSocketDisconnect, Request, Depends
from fastapi.staticfiles import StaticFiles
from fastapi.responses import Response
from starlette.background import BackgroundTask
from starlette.middleware.sessions import SessionMiddleware
from voice_agent import (
    process_audio,
    generate_opening_audio,
    classify_identity,
    generate_streaming_tts,
    stream_speech_response,
    translate_messages,
    generate_call_summary,
    async_client,
    base64,
    RealtimeAudioInput,
    RealtimeSpeechEnd,
    RealtimeSpeechStart
)
from silero_vad import load_silero_vad
from scipy.io import wavfile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from dotenv import load_dotenv
from database.connection import get_db, SessionLocal
from database.models import Customer, Call
from sqlalchemy.orm import Session
from supabase import create_client
from datetime import date, time as datetime_time
from typing import Optional, Literal
from decimal import Decimal



load_dotenv()
FFMPEG_PATH = get_ffmpeg_exe()
model = load_silero_vad()
VAD_CHUNK_SIZE = 512
model.reset_states()

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY")

supabase = create_client(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY
)

app = FastAPI()

FRONTEND_ORIGINS = [
    "http://127.0.0.1:5500",
    "http://localhost:5500",
    "https://payment-collection-agent.vercel.app",
    "https://payment-collection-agent.onrender.com",
    "https://payment-collection-agent-1.onrender.com"
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=FRONTEND_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

IS_PRODUCTION = os.getenv("ENVIRONMENT") == "production"

app.add_middleware(
    SessionMiddleware,
    secret_key=os.environ["SESSION_SECRET"],
    session_cookie="admin_session",
    max_age=60 * 60 * 8,
    same_site="none" if IS_PRODUCTION else "lax",
    https_only=IS_PRODUCTION
)


# CUSTOMER_FILE = Path(__file__).parent/"temp_customers.json"
RECORDINGS_DIR = Path(tempfile.gettempdir()) / "payment_call_recordings"


call_kpis= {}

def require_admin(request: Request):

    if not request.session.get("authenticated"):
        raise HTTPException(
            status_code=401,
            detail="Please login first."
        )

    return True

class LoginRequest(BaseModel):
    username: str
    password: str

class TranslationRequest(BaseModel):
    messages: list[str]


class SummaryRequest(BaseModel):
    call_id: str
    customer: dict
    messages: list[dict]


class OutcomeRequest(BaseModel):
    outcome: Literal[
        "promise_to_pay",
        "callback_requested",
        "paid_during_call",
        "refused_to_pay",
        "no_answer"
    ]

    promise_date: Optional[date] = None
    promise_amount: Optional[float] = None

    callback_date: Optional[date] = None
    callback_time: Optional[datetime_time] = None

    outcome_amount: Optional[float] = None
    admin_notes: Optional[str] = None

class CustomerUpload(BaseModel):
    id: str
    name: str
    product: str
    outstanding: Decimal
    overdue: bool
    overdue_amt: Decimal
    due_date: date


class CustomerUploadRequest(BaseModel):
    customers: list[CustomerUpload]

@app.post("/api/login")
async def admin_login(
    payload: LoginRequest,
    request: Request
):
    # Clear any previous authenticated session
    request.session.clear()

    # Read admin credentials from environment variables
    admin_username = os.getenv("ADMIN_USERNAME")
    admin_password_hash = os.getenv("ADMIN_PASSWORD_HASH")

    # Check whether environment variables are configured
    if not admin_username or not admin_password_hash:
        raise HTTPException(
            status_code=500,
            detail="Admin credentials are not configured."
        )

    # Verify username
    if payload.username != admin_username:
        raise HTTPException(
            status_code=401,
            detail="Invalid email or password."
        )

    # Verify password using bcrypt
    try:
        password_correct = bcrypt.checkpw(
            payload.password.encode("utf-8"),
            admin_password_hash.encode("utf-8")
        )
    except ValueError:
        raise HTTPException(
            status_code=500,
            detail="Invalid password hash configuration."
        )

    if not password_correct:
        raise HTTPException(
            status_code=401,
            detail="Invalid email or password."
        )

    # Create authenticated session
    request.session["authenticated"] = True
    request.session["admin"] = admin_username

    return {
        "success": True,
        "message": "Login successful"
    }

@app.get("/api/check-auth")
async def check_auth(request: Request):

    if not request.session.get("authenticated"):
        raise HTTPException(
            status_code=401,
            detail="Not authenticated"
        )

    return {
        "authenticated": True,
        "message": "Admin is authenticated"
    }


@app.post("/api/logout")
async def admin_logout(request: Request):

    request.session.clear()

    return {
        "success": True,
        "message": "Logged out successfully"
    }

async def stream_tts_background(websocket, answer, call_id, send_lock, stop_event):

    loop = asyncio.get_running_loop()
    tts_start = time.perf_counter()

    async def send_audio_chunk(chunk):
        async with send_lock:
            await websocket.send_bytes(chunk)

    def generate_and_send():
        for chunk in stream_speech_response(answer):

            if stop_event.is_set():
                break

            future = asyncio.run_coroutine_threadsafe(
                send_audio_chunk(chunk),
                loop
            )
            future.result()

    try:
        await asyncio.to_thread(generate_and_send)

        # If the customer interrupted, don't mark the stream as completed
        if stop_event.is_set():
            return

        tts_latency = time.perf_counter() - tts_start

        call_kpis[call_id]["tts"].append(tts_latency)

        async with send_lock:
            await websocket.send_json({
                "type": "agent_audio_end",
                "tts_latency": tts_latency
            })
    except Exception as error:
        print("Streaming TTS error:", repr(error))

        if not stop_event.is_set():
            try:
                async with send_lock:
                    await websocket.send_json({
                        "type": "agent_audio_error"
                    })
            except Exception:
                pass


async def stream_tts_from_queue(
    websocket, text_queue, call_id, send_lock, stop_event
):
    loop = asyncio.get_running_loop()

    async def send_audio_chunk(chunk):
        async with send_lock:
            await websocket.send_bytes(chunk)

    def generate_and_send(segment):

        segment_start = time.perf_counter()
        first_audio_time = None
        last_audio_time = None
        completed = False

        for chunk in stream_speech_response(segment):

            if stop_event.is_set():
                break

             # Record when the first audio chunk is generated
            current_time = time.perf_counter()

            if first_audio_time is None:
                first_audio_time = current_time

            last_audio_time = current_time

            future = asyncio.run_coroutine_threadsafe(
                send_audio_chunk(chunk),
                loop
            )

            future.result()
        else:
            # The generator finished without interruption
            completed = True

        if not completed or stop_event.is_set():
            return None

        if first_audio_time is None or last_audio_time is None:
            return None

        first_audio_latency = first_audio_time - segment_start
        generation_duration = last_audio_time - segment_start

        return {
            "first_audio": first_audio_latency,
            "generation": generation_duration
        }

    try:
        while not stop_event.is_set():

            # Wait for the next LLM text segment
            segment = await text_queue.get()

            # None means the LLM has finished generating
            if segment is None:
                break

            # Convert this sentence into audio
            tts_data = await asyncio.to_thread(
                generate_and_send,
                segment
            )
            if tts_data is not None and not stop_event.is_set():

                call_kpis[call_id]["tts"]["first_audio"].append(
                    tts_data["first_audio"]
                )

                call_kpis[call_id]["tts"]["generation"].append(
                    tts_data["generation"]
                )

        if stop_event.is_set():
            return


        async with send_lock:
            await websocket.send_json({
                "type": "agent_audio_end"
            })

    except Exception as error:
        print("Streaming TTS queue error:", repr(error))

        if not stop_event.is_set():
            try:
                async with send_lock:
                    await websocket.send_json({
                        "type": "agent_audio_error"
                    })
            except Exception:
                pass


@app.post("/api/customers/upload")
def upload_customers(
    request: CustomerUploadRequest,
    db: Session = Depends(get_db)
):
    try:
        uploaded_customers = []

        for customer_data in request.customers:
            existing_customer = db.query(Customer).filter(
                Customer.id == customer_data.id
            ).first()

            if existing_customer:
                raise HTTPException(
                    status_code=409,
                    detail=f"Customer ID {customer_data.id} already exists."
                )

            customer = Customer(**customer_data.model_dump())
            db.add(customer)
            uploaded_customers.append(customer_data.id)

        db.commit()

        return {
            "message": "Customers uploaded successfully",
            "uploaded_count": len(uploaded_customers),
            "customer_ids": uploaded_customers
        }

    except HTTPException:
        db.rollback()
        raise

    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))


def fetch_customer(db: Session, cust_id: str):

    customer = db.query(Customer).filter(
        Customer.id == cust_id
    ).first()

    if customer is None:
        raise HTTPException(
            status_code=404,
            detail="Customer Not Found"
        )

    return {
        "id": customer.id,
        "name": customer.name,
        "product": customer.product,
        "outstanding": float(customer.outstanding) if customer.outstanding is not None else None,
        "overdue": customer.overdue,
        "overdue_amt": float(customer.overdue_amt) if customer.overdue_amt is not None else None,
        "due_date": customer.due_date.isoformat() if customer.due_date else None,
        "latest_outcome": customer.latest_outcome,
        "latest_promise_date": customer.latest_promise_date.isoformat() if customer.latest_promise_date else None,
        "latest_promise_amount": float(customer.latest_promise_amount) if customer.latest_promise_amount is not None else None
    }

@app.get("/api/customers/{cust_id}", dependencies=[Depends(require_admin)])
def get_customer(cust_id:str, db: Session = Depends(get_db)):
    return fetch_customer(db, cust_id)

@app.get("/api/customers", dependencies=[Depends(require_admin)])
def get_all_customers(db : Session = Depends(get_db)):

    customers = db.query(Customer).all()
    customer_list = []

    for customer in customers:
        customer_list.append({
            "id": customer.id,
            "name": customer.name,
            "product": customer.product,
            "outstanding": float(customer.outstanding) if customer.outstanding is not None else None,
            "overdue": customer.overdue,
            "overdue_amt": float(customer.overdue_amt) if customer.overdue_amt is not None else None,
            "due_date": customer.due_date.isoformat() if customer.due_date else None,
            "latest_outcome": customer.latest_outcome,
            "latest_promise_date": customer.latest_promise_date.isoformat() if customer.latest_promise_date else None,
            "latest_promise_amount": float(customer.latest_promise_amount) if customer.latest_promise_amount is not None else None,
            "latest_callback_date": customer.latest_callback_date,
            "latest_callback_time": customer.latest_callback_time
        })

    return {
        "customers": customer_list,
        "total": len(customer_list)
    }

@app.post("/api/voice", dependencies=[Depends(require_admin)])
async def voice_endpoint(
    audio: UploadFile = File(...),
    cust_id: str = Form(...),
    db : Session = Depends(get_db)
    ):
    try:
        audio_bytes = await audio.read()

        customer_record = db.query(Customer).filter(
            Customer.id == cust_id
        ).first()

        if customer_record is None:
            raise HTTPException(
                status_code=404,
                detail="Customer Not Found"
            )

        customer = {
            "id": customer_record.id,
            "name": customer_record.name,
            "product": customer_record.product,
            "outstanding": float(customer_record.outstanding) if customer_record.outstanding is not None else None,
            "overdue": customer_record.overdue,
            "overdue_amt": float(customer_record.overdue_amt) if customer_record.overdue_amt is not None else None,
            "due_date": customer_record.due_date.isoformat() if customer_record.due_date else None
        }
        
        if not audio_bytes:
            raise HTTPException(
                status_code=400,
                detail="No audio received."
            )

        result = process_audio(
            audio_bytes,
            audio_extension=".webm",
            customer= customer,   
        )

        return result

    except HTTPException:
        raise

    except Exception as error:
        print("Voice agent error:", repr(error))
        raise HTTPException(
            status_code=500,
            detail="Voice processing failed."
        )


def calculate_avg(values):
    return round(sum(values) / len(values), 3) if values else None


@app.get("/api/kpi/{call_id}", dependencies=[Depends(require_admin)])
def get_kpi(call_id:str):
    kpis = call_kpis.get(call_id)

    if kpis is None:
        raise HTTPException(
            status_code=404,
            detail="Call KPI data not found"
        )
    return {
        "stt": {
            "first_partial_avg": calculate_avg(kpis["stt"]["first_partial"]),
            "finalization_avg": calculate_avg(kpis["stt"]["finalization"]),
            "total_avg": calculate_avg(kpis["stt"]["total"])
        },
        "llm": {
            "ttft_avg": calculate_avg(kpis["llm"]["ttft"]),
            "total_avg": calculate_avg(kpis["llm"]["total"])
        },
        "tts": {
            "first_audio_avg": calculate_avg(kpis["tts"]["first_audio"]),
            "generation_avg": calculate_avg(kpis["tts"]["generation"])
        }
    }


@app.post("/api/generate-summary", dependencies=[Depends(require_admin)])
async def generate_summary_endpoint(payload: SummaryRequest, db: Session = Depends(get_db)):
    try:
        summary = await asyncio.to_thread(
            generate_call_summary,
            payload.customer,
            payload.messages
        )

        summary_data = (
            json.loads(summary) if isinstance(summary, str) else summary
        )

        call_record = db.query(Call).filter(
            Call.call_id == payload.call_id
        ).first()

        if call_record is None:
            raise HTTPException(
                status_code=404,
                detail="Call record not found"
            )

        call_record.transcript = json.dumps(
            payload.messages,
            ensure_ascii=False
        )

        call_record.ai_summary = json.dumps(summary_data["summary"])
        call_record.next_step = summary_data["next_step"]

        db.commit()

        return {
            "summary": summary
        }

    except Exception as error:
        print("Summary generation error:", repr(error))

        raise HTTPException(
            status_code=500,
            detail="Failed to generate call summary."
        )

@app.post("/api/translate", dependencies=[Depends(require_admin)])
async def translate_endpoint(payload: TranslationRequest):

    try:
        translations = await asyncio.to_thread(
            translate_messages,
            payload.messages
        )

        return {
            "translations": translations
        }

    except Exception as error:
        print("Translation error:", repr(error))

        raise HTTPException(
            status_code=500,
            detail="Translation failed."
        )


def convert_webm_to_wav(recording_bytes, call_id):

    RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)

    # Final WAV location outside TemporaryDirectory
    wav_path = RECORDINGS_DIR / f"call-{call_id}.wav"

    try:
        with tempfile.TemporaryDirectory() as temp_dir:

            temp_dir = Path(temp_dir)
            webm_path = temp_dir / "input.webm"

            # Write uploaded WebM temporarily
            webm_path.write_bytes(recording_bytes)

            # Convert WebM to WAV
            command = [
                FFMPEG_PATH,
                "-y",
                "-i", str(webm_path),
                "-vn",
                "-ac", "1",
                "-ar", "16000",
                "-c:a", "pcm_s16le",
                str(wav_path)
            ]

            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=120
            )

            if result.returncode != 0:
                raise RuntimeError(
                    f"FFmpeg conversion failed: {result.stderr[-2000:]}"
                )

            if not wav_path.exists() or wav_path.stat().st_size <= 44:
                raise RuntimeError("Generated WAV file is invalid.")

        # Return the location of the saved WAV
        return wav_path

    except Exception:
        wav_path.unlink(missing_ok=True)
        raise


@app.post("/api/recordings/{call_id}", dependencies=[Depends(require_admin)])
async def upload_call_recording(
    call_id: str,
    cust_id: str = Form(...),
    recording: UploadFile = File(...),
    db: Session = Depends(get_db)
):
    try:
        # Validate call ID
        try:
            safe_call_id = str(uuid.UUID(call_id))
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail="Invalid call ID."
            )

         # Find existing call record
        call_record = db.query(Call).filter(
            Call.call_id == safe_call_id,
            Call.customer_id == cust_id
        ).first()

        if call_record is None:
            raise HTTPException(
                status_code=404,
                detail="Call record not found"
            )
        # Read uploaded WebM data
        recording_bytes = await recording.read()

        # Convert and temporarily save WAV
        wav_path = await asyncio.to_thread(
            convert_webm_to_wav,
            recording_bytes,
            safe_call_id
        )

        # Read converted WAV file
        wav_bytes = wav_path.read_bytes()

        # Storage object path
        storage_path = f"calls/{safe_call_id}.wav"

        #upload WAV to supabase storage
        await asyncio.to_thread(
            lambda : supabase.storage
                .from_("call-recordings")
                .upload(
                    storage_path,
                    wav_bytes,
                    file_options={
                        "content-type": "audio/wav",
                        "upsert": "true"
                    }
                )
        )

        # Save storage path to calls table
        call_record.recording_path = storage_path
        db.commit()


        # Return JSON confirmation instead of WAV bytes
        return {
            "message": "Recording uploaded successfully",
            "call_id": safe_call_id,
            "recording_path" : storage_path,
            "size_bytes": len(wav_bytes)
        }

    except HTTPException:
        raise

    except Exception as error:
        db.rollback()
        print("Recording upload error", repr(error))

        raise HTTPException(
            status_code=500,
            detail="Recording upload failed."
        )


def delete_recording_file(file_path: Path):
    try:
        file_path.unlink(missing_ok=True)

    except OSError as error:
        print("Recording cleanup failed:", repr(error))


@app.get("/api/recordings/{call_id}", dependencies=[Depends(require_admin)])
async def get_call_recording(
    call_id: str,
    db: Session = Depends(get_db)
):

    try:
        # Validate call ID
        try:
            safe_call_id = str(uuid.UUID(call_id))
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail="Invalid call ID."
            )

         # Find call record in database
        call_record = db.query(Call).filter(
            Call.call_id == safe_call_id
        ).first()

        if call_record is None:
            raise HTTPException(
                status_code=404,
                detail="Call record not found."
            )

        # Get recording path from database
        recording_path = call_record.recording_path

        if not recording_path:
            raise HTTPException(
                status_code=404,
                detail="Call record not found."
            )

        wav_bytes = await asyncio.to_thread(
            lambda: supabase.storage
                .from_("call-recordings")
                .download(recording_path)
        )


        #return WAV audio

        return Response(
            content = wav_bytes,
            media_type="audio/wav",
            headers={
                "content-Disposition":
                    f'inline;filename="call-{safe_call_id}.wav"'
            }
        )


    except HTTPException:
        raise

    except Exception as error:
        print("Recording fetch error:", repr(error))

        raise HTTPException(
            status_code=500,
            detail="Unable to fetch recording."
        )


async def send_opening_audio_stream(websocket, opening_result, send_lock, stop_event=None):

    loop = asyncio.get_running_loop()

    # Send greeting text and indicate that audio streaming is starting
    async with send_lock:
        await websocket.send_json({
            "type": "agent_message_start",
            "answer": opening_result["answer"],
            "audio_mime_type": "audio/mpeg"
        })

    async def send_audio_chunk(chunk):
        async with send_lock:
            await websocket.send_bytes(chunk)

    def stream_and_send():
        for chunk in opening_result["audio_stream"]:
            if stop_event and stop_event.is_set():
                break

            future = asyncio.run_coroutine_threadsafe(
                send_audio_chunk(chunk),
                loop
            )

            future.result()

    await asyncio.to_thread(stream_and_send)

    # Notify frontend that greeting audio is complete
    async with send_lock:
        await websocket.send_json({
            "type": "agent_audio_end"
        })

@app.websocket("/ws/audio")
async def audio_websocket(websocket: WebSocket, cust_id:str):
    if not websocket.session.get("authenticated"):
        await websocket.close(
            code = 1008,
            reason = "Authentication required"
        )
        return 
    await websocket.accept()
    send_lock = asyncio.Lock()
    active_tts_stop = threading.Event()

    db = SessionLocal()

    call_id = str(uuid.uuid4())
    conversation_history = []

    call_kpis[call_id] = {
        "stt": {
            "first_partial": [],
            "finalization": [],
            "total": []
        },
        "llm": {
                "ttft": [],
                "total": []
            },
        "tts": {
            "first_audio": [],
            "generation": []
        }
    }

    customer = fetch_customer(db, cust_id)

    new_call = Call(
        call_id=call_id,
        customer_id=cust_id
    )

    db.add(new_call)
    db.commit()
    
    await websocket.send_json({
        "type": "call_started",
        "call_id": call_id
    })
    
    identity_verified = False
    identity_uncertain_count = 0
    audio_buffer = np.array([], dtype=np.float32)
    speech_started = False
    silence_chunks = 0
    SILENCE_LIMIT = 32
    speech_confirmation_count = 0
    SPEECH_CONFIRMATION_LIMIT = 5
    utterance_buffer = []
    temp_utterance_buffer = []

    try:
        background_tasks = set()
        async with async_client.speech_to_text_realtime_streaming.connect(
            language_code="hi-IN",
            model="saaras:v4",
            stream_type="fast",
            endpointing="manual",
            encoding="linear16",
            sample_rate="16000"
        ) as stt_ws:

            stt_final_queue = asyncio.Queue()

            stt_first_audio_time = None
            stt_first_partial_time = None
            stt_speech_end_time = None
            stt_final_time = None

            async def receive_stt_events():

                nonlocal stt_first_partial_time, stt_final_time

                async for stt_message in stt_ws:

                    if stt_message.event == "transcript.partial":

                        if stt_first_partial_time is None:
                            stt_first_partial_time = time.perf_counter()


                        async with send_lock:
                            await websocket.send_json({
                                "type": "stt_partial",
                                "transcript": stt_message.text
                            })

                    elif stt_message.event == "transcript.final":

                        stt_final_time = time.perf_counter()

                        await stt_final_queue.put(stt_message.text)

                        async with send_lock:
                            await websocket.send_json({
                                "type": "stt_final",
                                "transcript": stt_message.text
                            })

                    elif stt_message.event == "error":

                        print("Sarvam STT Error:", stt_message.message)

            asyncio.create_task(
                receive_stt_events()
            )

            opening_result = await asyncio.to_thread(
                generate_opening_audio,
                customer
            )

            opening_task = asyncio.create_task(
                send_opening_audio_stream(
                    websocket,
                    opening_result,
                    send_lock,
                    active_tts_stop
                )
            )

            while True:
                message = await websocket.receive()

                if message["type"] == "websocket.disconnect":
                    break

                if message.get("text") == "end_of_audio":
                    break


                audio_chunk = message.get("bytes")

                if audio_chunk is None:
                    continue

                if len(audio_chunk) % 2 != 0:
                    continue

                pcm_samples = np.frombuffer(audio_chunk, dtype=np.int16)

                audio_float = pcm_samples.astype(np.float32) / 32768.0
                audio_buffer = np.concatenate((audio_buffer, audio_float))

                while len(audio_buffer) >= VAD_CHUNK_SIZE:
                    vad_chunk = audio_buffer[:VAD_CHUNK_SIZE]
                    audio_buffer = audio_buffer[VAD_CHUNK_SIZE:]

                    audio_tensor = torch.from_numpy(vad_chunk.copy())
                    speech_prob = model(audio_tensor, 16000).item()

                    speech_just_confirmed = False

                    if speech_prob >= 0.5:

                        if not speech_started:
                            speech_confirmation_count += 1
                            print("speech detect")
                            temp_utterance_buffer.append(vad_chunk)

                            if speech_confirmation_count >= SPEECH_CONFIRMATION_LIMIT:

                                speech_started = True
                                speech_just_confirmed = True

                                stt_first_audio_time = None
                                stt_first_partial_time = None
                                stt_speech_end_time = None
                                stt_final_time = None

                                # Tell Sarvam that customer speech has started

                                await stt_ws.send_realtime_speech_start(
                                    RealtimeSpeechStart()
                                )

                                # Send the buffered speech chunks to Sarvam
                                for buffered_chunk in temp_utterance_buffer:

                                    audio_int16 = (
                                        np.clip(buffered_chunk, -1, 1) * 32767
                                    ).astype(np.int16)

                                    audio_bytes = audio_int16.tobytes()

                                    audio_base64 = base64.b64encode(
                                        audio_bytes
                                    ).decode("utf-8")

                                    if stt_first_audio_time is None:
                                        stt_first_audio_time = time.perf_counter()

                                    await stt_ws.send_realtime_audio_input(
                                        RealtimeAudioInput(audio=audio_base64)
                                    )

                                utterance_buffer.extend(temp_utterance_buffer)
                                temp_utterance_buffer = []

                                speech_confirmation_count = 0
                                if active_tts_stop is not None:
                                    active_tts_stop.set()
                                async with send_lock:
                                    await websocket.send_json({"type": "speech_started"})       

                        silence_chunks = 0
                    else:
                        if not speech_started:
                            speech_confirmation_count = 0
                            temp_utterance_buffer =[]

                
                    if speech_started and not speech_just_confirmed:
                        utterance_buffer.append(vad_chunk)
                        audio_int16 = (
                            np.clip(vad_chunk, -1, 1) * 32767
                        ).astype(np.int16)

                        audio_base64 = base64.b64encode(
                            audio_int16.tobytes()
                        ).decode("utf-8")

                        if stt_first_audio_time is None:
                            stt_first_audio_time = time.perf_counter()

                        await stt_ws.send_realtime_audio_input(
                            RealtimeAudioInput(audio=audio_base64)
                        )

                    if speech_prob < 0.5 and speech_started:
                        silence_chunks += 1

                        if silence_chunks >= SILENCE_LIMIT:

                            await stt_ws.send_realtime_speech_end(
                                RealtimeSpeechEnd()
                            )

                            stt_speech_end_time = time.perf_counter()
                            utterance_audio = np.concatenate(utterance_buffer)
                            utterance_buffer = []
                            speech_started = False
                            silence_chunks = 0
                            speech_confirmation_count = 0
                            temp_utterance_buffer = []
                            # Convert float32 audio to int16 PCM
                            audio_int16 = (np.clip(utterance_audio, -1, 1) * 32767).astype(np.int16)

                            # Write WAV audio into memory
                            wav_buffer = io.BytesIO()
                            wavfile.write(wav_buffer, 16000, audio_int16)

                            # Get WAV bytes for process_audio()
                            wav_bytes = wav_buffer.getvalue()
                            wav_buffer.close()

                            
                            if not identity_verified:
                               
                                customer_message = await stt_final_queue.get()
                                customer_message = customer_message.strip()
                                llm_start_time = stt_final_time

                                if customer_message and all([
                                    stt_first_audio_time is not None,
                                    stt_first_partial_time is not None,
                                    stt_speech_end_time is not None,
                                    stt_final_time is not None
                                ]):
                                    stt_first_partial_latency = (
                                        stt_first_partial_time - stt_first_audio_time
                                    )

                                    stt_finalization_latency = (
                                        stt_final_time - stt_speech_end_time
                                    )

                                    stt_total_latency = (
                                        stt_final_time - stt_first_audio_time
                                    )


                                if not customer_message:
                                    utterance_buffer = []
                                    speech_started = False
                                    silence_chunks = 0
                                    speech_confirmation_count = 0
                                    temp_utterance_buffer = []
                                    continue

                                identity_result = await asyncio.to_thread(
                                    classify_identity,
                                    customer_message
                                )

                                async with send_lock:
                                    await websocket.send_json({
                                        "type": "customer_transcript",
                                        "transcript": customer_message
                                    })

                                if identity_result == "true":
            
                                    identity_verified = True
                                    opening_text = f"""धन्यवाद जी, मैं आपके {customer["product"]} के बकाया भुगतान के संबंध में जानकारी देने के लिए कॉल कर रही हूँ। कृपया बताइए कि आप अपना {customer["overdue_amt"]} कब तक चुका देंगे? """
                                    opening_result = await asyncio.to_thread(
                                        generate_streaming_tts,
                                        opening_text
                                    )
                                    await send_opening_audio_stream(
                                        websocket,
                                        opening_result,
                                        send_lock
                                    )

                                    utterance_buffer = []
                                    temp_utterance_buffer = []
                                    speech_started = False
                                    silence_chunks = 0
                                    speech_confirmation_count = 0

                                elif identity_result == "false":
                                    closing_text = "कोई बात नहीं जी, असुविधा के लिए क्षमा चाहती हूँ। आपका दिन शुभ हो।"

                                    closing_result = await asyncio.to_thread(
                                        generate_streaming_tts,
                                        closing_text
                                    )

                                    await send_opening_audio_stream(
                                        websocket,
                                        closing_result,
                                        send_lock
                                    )
                                    break

                                else:
                                    identity_uncertain_count += 1

                                    if identity_uncertain_count == 1:
                                        opening_result = await asyncio.to_thread(
                                            generate_opening_audio,
                                            customer
                                        )

                                        await send_opening_audio_stream(
                                            websocket,
                                            opening_result,
                                            send_lock
                                        )
                                    else:
                                        retry_text = (
                                            f"माफ़ कीजिए, क्या आप {customer.get('name', 'ग्राहक')} "
                                            "बोल रहे हैं? कृपया हाँ या नहीं में बताइए।"
                                        )


                                        retry_result = await asyncio.to_thread(
                                            generate_streaming_tts,
                                            retry_text
                                        )

                                        await send_opening_audio_stream(
                                            websocket,
                                            retry_result,
                                            send_lock
                                        )
                                        break
                                    utterance_buffer = []
                                    temp_utterance_buffer = []
                                    speech_started = False
                                    silence_chunks = 0
                                    speech_confirmation_count = 0

                                continue


                            # Get the final transcript from Realtime STT
                            customer_message = await stt_final_queue.get()
                            customer_message = customer_message.strip()
                            llm_start_time = stt_final_time

                            stt_first_partial_latency = None
                            stt_finalization_latency = None
                            stt_total_latency = None

                            if customer_message and all([
                                stt_first_audio_time is not None,
                                stt_first_partial_time is not None,
                                stt_speech_end_time is not None,
                                stt_final_time is not None
                            ]):
                                stt_first_partial_latency = (
                                    stt_first_partial_time - stt_first_audio_time
                                )

                                stt_finalization_latency = (
                                    stt_final_time - stt_speech_end_time
                                )

                                stt_total_latency = (
                                    stt_final_time - stt_first_audio_time
                                )

                                if stt_first_partial_latency is not None:
                                    call_kpis[call_id]["stt"]["first_partial"].append(
                                        stt_first_partial_latency
                                    )

                                if stt_finalization_latency is not None:
                                    call_kpis[call_id]["stt"]["finalization"].append(
                                        stt_finalization_latency
                                    )

                                if stt_total_latency is not None:
                                    call_kpis[call_id]["stt"]["total"].append(
                                        stt_total_latency
                                    )

                            stt_latencies = {
                                "first_partial": stt_first_partial_latency,
                                "finalization": stt_finalization_latency,
                                "total": stt_total_latency
                            }

                            if not customer_message:
                                continue

                            text_queue = asyncio.Queue()

                            loop = asyncio.get_running_loop()

                            active_tts_stop = threading.Event()

                            def on_text_segment(segment, queue=text_queue, event_loop=loop):
                                future = asyncio.run_coroutine_threadsafe(
                                    queue.put(segment),
                                    event_loop
                                )
                                future.result()

                            async with send_lock:
                                await websocket.send_json({
                                    "type": "agent_stream_start"
                                })
                            # Start TTS consumer BEFORE starting/waiting for LLM
                            tts_task = asyncio.create_task(
                                stream_tts_from_queue(
                                    websocket,
                                    text_queue,
                                    call_id,
                                    send_lock,
                                    active_tts_stop
                                )
                            )
                            
                            # Send transcript directly to the LLM
                            llm_task = asyncio.create_task(
                                asyncio.to_thread(
                                    process_audio,
                                    customer=customer,
                                    stream_tts=True,
                                    customer_message=customer_message,
                                    stt_latencies=stt_latencies,
                                    llm_start_time=llm_start_time,
                                    on_text_segment=on_text_segment,
                                    messages=conversation_history
                                )
                            )

                            async def finish_llm_and_tts(
                                current_llm_task,
                                current_text_queue,
                                current_tts_task
                            ):

                                try:
                                    # Wait for LLM generation to finish
                                    result = await current_llm_task

                                    if result is not None:

                                        llm_data = result["latency"]["llm"]

                                        if llm_data["ttft"] is not None:
                                            call_kpis[call_id]["llm"]["ttft"].append(
                                                llm_data["ttft"]
                                            )

                                        if llm_data["total"] is not None:
                                            call_kpis[call_id]["llm"]["total"].append(
                                                llm_data["total"]
                                            )

                                        # Send complete LLM response to frontend
                                        async with send_lock:
                                            await websocket.send_json({
                                                "type": "agent_response",
                                                **result
                                            })

                                except Exception as error:
                                    print("LLM processing error:", repr(error))

                                finally:
                                    # Tell TTS that no more sentences are coming
                                    await current_text_queue.put(None)

                                    # Wait for TTS to finish
                                    await current_tts_task


                            # Run completion handling in the background
                            completion_task = asyncio.create_task(
                                finish_llm_and_tts(
                                    llm_task,
                                    text_queue,
                                    tts_task
                                )
                            )
                            background_tasks.add(completion_task)
                            completion_task.add_done_callback(
                                background_tasks.discard
                            )

                            utterance_buffer = []
                            temp_utterance_buffer = []
                            speech_started = False
                            silence_chunks = 0
                            speech_confirmation_count = 0
                        
                    continue
                async with send_lock:
                    await websocket.send_text("chunk_received")
    except Exception as e:
        import traceback

        print("\n========== WEBSOCKET ERROR ==========")
        print("Error Type:", type(e).__name__)
        print("Error Message:", repr(e))
        traceback.print_exc()
        print("=====================================")

    finally:
        if active_tts_stop is not None:
            active_tts_stop.set()
        db.close()



@app.post( "/api/calls/{call_id}/outcome",dependencies=[Depends(require_admin)] )
def save_call_outcome(
    call_id: str,
    request: OutcomeRequest,
    db: Session = Depends(get_db)
):
    try:
        # 1. Validate call ID
        try:
            call_uuid = uuid.UUID(call_id)
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail="Invalid call ID"
            )

        # 2. Find the call
        call = db.query(Call).filter(
            Call.call_id == call_uuid
        ).first()

        if not call:
            raise HTTPException(
                status_code=404,
                detail="Call not found"
            )

        # 3. Validate outcome-specific fields
        if request.outcome == "promise_to_pay":
            if not request.promise_date or not request.promise_amount or request.promise_amount <= 0:
                raise HTTPException(
                    status_code=400,
                    detail="Promise date and valid amount are required"
                )

        elif request.outcome == "callback_requested":
            if not request.callback_date or not request.callback_time:
                raise HTTPException(
                    status_code=400,
                    detail="Callback date and time are required"
                )

        elif request.outcome == "paid_during_call":
            if not request.outcome_amount or request.outcome_amount <= 0:
                raise HTTPException(
                    status_code=400,
                    detail="Valid payment amount is required"
                )

        # 4. Save outcome in calls table
        call.admin_outcome = request.outcome
        call.admin_notes = request.admin_notes

        # Clear old outcome-specific values
        call.promise_date = None
        call.promise_amount = None
        call.callback_date = None
        call.callback_time = None
        call.outcome_amount = None

        if request.outcome == "promise_to_pay":
            call.promise_date = request.promise_date
            call.promise_amount = request.promise_amount

        elif request.outcome == "callback_requested":
            call.callback_date = request.callback_date
            call.callback_time = request.callback_time

        elif request.outcome == "paid_during_call":
            call.outcome_amount = request.outcome_amount

        # 5. Find customer's latest call
        latest_call = db.query(Call).filter(
            Call.customer_id == call.customer_id
        ).order_by(
            Call.call_started_at.desc().nullslast(),
            Call.call_id.desc()
        ).first()

        # 6. Update customer cache only if this is latest call
        if latest_call and latest_call.call_id == call.call_id:

            customer = db.query(Customer).filter(
                Customer.id == call.customer_id
            ).first()

            if customer:
                customer.latest_outcome = request.outcome

                customer.latest_promise_date = (
                    request.promise_date
                    if request.outcome == "promise_to_pay"
                    else None
                )

                customer.latest_promise_amount = (
                    request.promise_amount
                    if request.outcome == "promise_to_pay"
                    else None
                )

                customer.latest_callback_date = (
                    request.callback_date
                    if request.outcome == "callback_requested"
                    else None
                )

                customer.latest_callback_time = (
                    request.callback_time
                    if request.outcome == "callback_requested"
                    else None
                )

        # 7. Commit both updates together
        db.commit()

        return {
            "success": True,
            "message": "Call outcome saved successfully",
            "call_id": str(call.call_id),
            "outcome": call.admin_outcome
        }

    except HTTPException:
        db.rollback()
        raise

    except Exception as e:
        db.rollback()
        print("Save outcome error:", repr(e))

        raise HTTPException(
            status_code=500,
            detail="Failed to save call outcome"
        )

@app.get("/api/calls/{call_id}/outcome")
def get_call_outcome(
    call_id: str,
    db: Session = Depends(get_db)
):
    try:
        call_uuid = uuid.UUID(call_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid call ID")

    call = db.query(Call).filter(
        Call.call_id == call_uuid
    ).first()

    if not call:
        raise HTTPException(status_code=404, detail="Call not found")

    return {
        "call_id": str(call.call_id),
        "admin_outcome": call.admin_outcome,
        "admin_notes": call.admin_notes,
        "promise_date": call.promise_date,
        "promise_amount": float(call.promise_amount) if call.promise_amount is not None else None,
        "callback_date": call.callback_date,
        "callback_time": call.callback_time,
        "outcome_amount": float(call.outcome_amount) if call.outcome_amount is not None else None
    }

app.mount(
    "/",
    StaticFiles(directory="frontend", html=True),
    name="frontend"
)
