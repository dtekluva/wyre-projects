# Stock issued to (or returned from) a project can be kept off its budget: the stock still counts as installed, but no
# actual posts for it. Akanimo, 2026-11-26 — 60 panels on Asokoro were not the project's cost.

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("tracker", "0016_project_narratives"),
    ]

    operations = [
        migrations.AddField(
            model_name="stockmovement",
            name="off_budget",
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name="stockmovement",
            name="off_budget_note",
            field=models.TextField(blank=True, null=True),
        ),
    ]
