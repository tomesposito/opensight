# Expired uploads in Data sources (#580)

With synthetic data and the hosted handlers, Chromium showed **January
orders.csv**, **File** and **Upload expired**. At 1280 pixels the actions
fit on one line. At 390 pixels they wrapped within the cell without horizontal
scrolling. **Upload again** opened the connector picker. **Remove** cleared
the row after a catalog reload. **Create dataset** stayed disabled on the
expired row. The unnamed file beside it appeared as **Uploaded file**.

The rebuilt offline demo kept the empty table and the notice that uploads
need an API. As in `qs-data-landing.jpg`, the Data card groups **Datasets**,
**Topics** and **Data sources** above search and the table. The reference
shows datasets and has no expired upload row to compare. Visual fidelity
was not measured. The offline tour and the hosted fixture check recorded
no page errors or external requests.
