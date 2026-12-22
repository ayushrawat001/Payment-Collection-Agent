import uuid

from sqlalchemy import Column, Boolean, String, Date, DateTime, Numeric, ForeignKey, Integer, Text, Time
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.sql import func

from database.connection import Base

class Customer(Base):
    __tablename__ = "customers"

    id = Column(String, primary_key=True)
    name = Column(String, nullable=False)
    product = Column(String)
    outstanding = Column(Numeric(12,2))
    overdue = Column(Boolean, default=False)
    overdue_amt = Column(Numeric(12,2))
    due_date = Column(Date)

    latest_outcome = Column(String)
    latest_promise_date = Column(Date)
    latest_promise_amount = Column(Numeric(12, 2))

    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    latest_callback_date = Column(Date, nullable=True)
    latest_callback_time = Column(Time, nullable=True)



class Call(Base):
    __tablename__ = "calls"

    call_id = Column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4
    )

    customer_id = Column(
        String,
        ForeignKey("customers.id"),
        nullable=False
    )

    call_started_at = Column(DateTime(timezone=True),server_default=func.now())
    call_ended_at = Column(DateTime(timezone=True))
    duration_seconds = Column(Integer)

    transcript = Column(Text)
    ai_summary = Column(Text)
    next_step = Column(Text)

    admin_outcome = Column(String)
    admin_notes = Column(Text)

    promise_date = Column(Date)
    promise_amount = Column(Numeric(12, 2))

    recording_path = Column(Text)

    created_at = Column(
        DateTime(timezone=True),
        server_default=func.now()
    )

    callback_date = Column(Date)
    callback_time = Column(Time)
    outcome_amount = Column(Numeric(12, 2))
