// Minimal stand-in for the UVM library (fixture only): enough classes for
// the class hierarchy, factory registries and TLM ports used by the testbench.
`include "uvm_macros.svh"
package uvm_pkg;
  typedef enum {UVM_NONE, UVM_LOW, UVM_MEDIUM, UVM_HIGH} uvm_verbosity;

  virtual class uvm_void;
  endclass

  class uvm_object extends uvm_void;
    string m_name;
    function new(string name = "");
      m_name = name;
    endfunction
    virtual function string get_name();
      return m_name;
    endfunction
  endclass

  class uvm_phase extends uvm_object;
    function new(string name = "phase");
      super.new(name);
    endfunction
  endclass

  class uvm_report_object extends uvm_object;
    function new(string name = "");
      super.new(name);
    endfunction
  endclass

  class uvm_component extends uvm_report_object;
    uvm_component m_parent;
    function new(string name, uvm_component parent);
      super.new(name);
      m_parent = parent;
    endfunction
    virtual function void build_phase(uvm_phase phase);
    endfunction
    virtual function void connect_phase(uvm_phase phase);
    endfunction
    virtual task run_phase(uvm_phase phase);
    endtask
    virtual function string get_full_name();
      return m_name;
    endfunction
    function uvm_component get_parent();
      return m_parent;
    endfunction
    function void set_type_override_by_type(uvm_object original_type, uvm_object override_type);
    endfunction
    function void set_inst_override_by_type(string relative_inst_path, uvm_object original_type, uvm_object override_type);
    endfunction
  endclass

  class uvm_component_registry #(type T = uvm_component, string Tname = "<unknown>") extends uvm_object;
    static function T create(string name, uvm_component parent);
      T obj = new(name, parent);
      return obj;
    endfunction
    static function uvm_component_registry #(T, Tname) get();
      uvm_component_registry #(T, Tname) me = new();
      return me;
    endfunction
    static function void set_type_override(uvm_object override_type);
    endfunction
  endclass

  class uvm_object_registry #(type T = uvm_object, string Tname = "<unknown>") extends uvm_object;
    static function T create(string name = "");
      T obj = new(name);
      return obj;
    endfunction
    static function uvm_object_registry #(T, Tname) get();
      uvm_object_registry #(T, Tname) me = new();
      return me;
    endfunction
  endclass

  class uvm_sequence_item extends uvm_object;
    function new(string name = "uvm_sequence_item");
      super.new(name);
    endfunction
  endclass

  class uvm_seq_item_pull_port #(type REQ = uvm_sequence_item, type RSP = REQ) extends uvm_object;
    REQ m_last;
    function new(string name = "seq_item_port");
      super.new(name);
    endfunction
    task get_next_item(output REQ t);
      t = m_last;
    endtask
    function void item_done();
    endfunction
  endclass

  class uvm_analysis_port #(type T = uvm_object) extends uvm_object;
    function new(string name = "ap");
      super.new(name);
    endfunction
    function void write(T t);
      if (t == null) return;
    endfunction
  endclass

  class uvm_sequencer_base extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_sequencer #(type REQ = uvm_sequence_item, type RSP = REQ) extends uvm_sequencer_base;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_driver #(type REQ = uvm_sequence_item, type RSP = REQ) extends uvm_component;
    uvm_seq_item_pull_port #(REQ, RSP) seq_item_port;
    REQ req;
    RSP rsp;
    function new(string name, uvm_component parent);
      super.new(name, parent);
      seq_item_port = new("seq_item_port");
    endfunction
  endclass

  class uvm_monitor extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_agent extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_scoreboard extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_env extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  class uvm_test extends uvm_component;
    function new(string name, uvm_component parent);
      super.new(name, parent);
    endfunction
  endclass

  task run_test(string test_name = "");
    $display("run_test %s", test_name);
  endtask
endpackage
