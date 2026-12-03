class my_monitor extends uvm_monitor;
  `uvm_component_utils(my_monitor)
  my_cfg cfg;
  uvm_analysis_port #(my_item) ap;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual function void build_phase(uvm_phase phase);
    ap = new("ap");
  endfunction

  virtual task run_phase(uvm_phase phase);
    my_item tr;
    forever begin
      @(posedge cfg.vif.clk);
      if (cfg.vif.valid) begin
        tr = my_item::type_id::create("tr");
        tr.data = cfg.vif.data;
        ap.write(tr);
      end
    end
  endtask
endclass
